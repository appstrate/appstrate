// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { ApiError } from "../../../src/lib/errors.ts";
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
