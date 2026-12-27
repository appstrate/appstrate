// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, spyOn } from "bun:test";
import { ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { ApiError } from "../../../src/lib/errors.ts";
import { logger } from "../../../src/lib/logger.ts";
import { mcpServerFailure } from "../../../src/services/credential-proxy/mcp-over-proxy.ts";

const input = {
  integrationId: "@acme/remote",
  url: "https://mcp.example.com/mcp",
  access: { kind: "unauthenticated" } as const,
};

describe("mcpServerFailure — a malformed result", () => {
  it("names what the server answered wrong, as a gateway fault", () => {
    const err = new SdkError(
      SdkErrorCode.InvalidResult,
      'Invalid result for tools/list: tools.0.inputSchema.type expected "object"',
    );
    const failure = mcpServerFailure(new Error("listing failed", { cause: err }), input);
    expect(failure).toBeInstanceOf(ApiError);
    const problem = failure as ApiError;
    expect(problem.status).toBe(502);
    expect(problem.message).toContain("answered a malformed result");
    expect(problem.message).toContain("tools.0.inputSchema.type");
  });

  it("keeps the generic answer for a fault that is not a malformed result", () => {
    const failure = mcpServerFailure(new Error("boom"), input) as ApiError;
    expect(failure.status).toBe(502);
    expect(failure.message).not.toContain("malformed result");
  });
});

describe("mcpServerFailure — an exchange its caller ended", () => {
  it("is logged unless the caller cancelled it, and answered the same", () => {
    const warn = spyOn(logger, "warn");
    const failed = (signal?: AbortSignal) => {
      warn.mockClear();
      const { message } = mcpServerFailure(new Error("boom"), {
        ...input,
        ...(signal ? { signal } : {}),
      });
      return { message, logged: warn.mock.calls.length };
    };
    try {
      const { message } = failed();
      const late = AbortSignal.abort(new DOMException("Too long", "TimeoutError"));
      for (const signal of [undefined, new AbortController().signal, late]) {
        expect(failed(signal)).toEqual({ message, logged: 1 });
      }
      for (const reason of [undefined, new Error("The message ended")]) {
        expect(failed(AbortSignal.abort(reason))).toEqual({ message, logged: 0 });
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe("mcpServerFailure — what the server says it requires", () => {
  const detailOf = (code: number, data: unknown) =>
    mcpServerFailure(new ProtocolError(code, "Refused", data), { ...input, toolCall: true })
      .message;

  it("says that the platform lacks a capability, and repeats nothing the server named", () => {
    for (const data of [{ requiredCapabilities: { sampling: {} } }, undefined]) {
      expect(detailOf(-32021, data)).toEndWith(
        " The server requires a client capability the platform does not have: the same call gets the same answer, whatever the connection.",
      );
    }
  });

  it("shows a page to open only at an address that reads as its host", () => {
    const said = (...urls: unknown[]) =>
      detailOf(-32042, { elicitations: urls.map((url) => ({ mode: "url", url })) });
    expect(said("https://provider.example/a?b=1")).toEndWith(": https://provider.example/a?b=1");
    for (const url of [
      "http://provider.example/a",
      "javascript:void 0",
      "https://known.example@provider.example/a",
      `https://provider.example/${"a".repeat(3000)}`,
      "not an address",
      undefined,
    ]) {
      expect(said(url)).toEndWith("until then it gets the same answer.");
      // One that cannot be shown hides no other.
      expect(said(url, "https://provider.example/b")).toEndWith("https://provider.example/b");
    }
    expect(detailOf(-32042, null)).toContain("The user has to complete a step");
  });
});
