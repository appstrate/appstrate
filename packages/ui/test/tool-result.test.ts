// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { turnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import {
  extractErrorMessage,
  httpStatusOf,
  toolOutputOf,
  toolResultFailed,
} from "../src/transcript/tool-result.ts";

describe("toolResultFailed", () => {
  it("a failing payload followed by the budget note still reads as a failure", () => {
    const enveloped = {
      content: [
        { type: "text", text: JSON.stringify({ status: 502, error: "upstream unavailable" }) },
        turnBudgetNoteBlock("[turn budget] 7m44s left in this turn, step 1/16."),
      ],
    };
    expect(toolResultFailed(enveloped)).toBe(true);
  });

  it("a 2xx result is no failure", () => {
    expect(toolResultFailed({ status: 200, body: {} })).toBe(false);
  });

  it("HTTP >= 400 in the result is a failure", () => {
    expect(toolResultFailed({ status: 404, error: "nope" })).toBe(true);
  });

  it("an absent result is no failure", () => {
    expect(toolResultFailed(undefined)).toBe(false);
  });

  it("reads through an MCP envelope before judging", () => {
    const enveloped = { content: [{ type: "text", text: JSON.stringify({ status: 500 }) }] };
    expect(toolResultFailed(enveloped)).toBe(true);
  });
});

describe("extractErrorMessage", () => {
  it("prefers an explicit error string", () => {
    expect(extractErrorMessage({ error: "boom" })).toBe("boom");
  });

  it("falls back to a ProtocolError message", () => {
    expect(extractErrorMessage({ code: -32602, message: "bad params" })).toBe("bad params");
  });

  it("digs problem+json detail out of an HTTP error body", () => {
    expect(
      extractErrorMessage({
        status: 400,
        body: { title: "Bad Request", detail: "name is required" },
      }),
    ).toBe("name is required");
  });

  it("uses body.message when no detail/title", () => {
    expect(extractErrorMessage({ status: 422, body: { message: "validation failed" } })).toBe(
      "validation failed",
    );
  });

  it("uses a string error body verbatim", () => {
    expect(extractErrorMessage({ status: 500, body: "boom" })).toBe("boom");
  });

  it("synthesizes from HTTP status when the body carries no message", () => {
    expect(extractErrorMessage({ status: 503 })).toBe("HTTP 503");
    expect(extractErrorMessage({ status: 403, body: {} })).toBe("HTTP 403");
  });

  it("reads a refusal's JSON error text for its message, never its JSON", () => {
    const refusal = JSON.stringify({ code: "missing_argument", error: "method is required." });
    expect(extractErrorMessage(refusal)).toBe("method is required.");
    expect(extractErrorMessage({ error: refusal })).toBe("method is required.");
  });

  it("reads a nested error or refusal object", () => {
    expect(extractErrorMessage({ error: { code: "forbidden", detail: "Refusé" } })).toBe("Refusé");
    expect(extractErrorMessage({ refusal: { message: "not listed" } })).toBe("not listed");
  });

  it("says what a batch's first failed request says", () => {
    expect(extractErrorMessage({ results: [{ status: 200 }, { status: 404 }] })).toBe("HTTP 404");
  });
});

describe("httpStatusOf", () => {
  it("reads a numeric status", () => {
    expect(httpStatusOf({ status: 201, body: {} })).toBe(201);
  });

  it("returns undefined when absent", () => {
    expect(httpStatusOf({ body: {} })).toBeUndefined();
  });
});

describe("toolOutputOf", () => {
  const mcp = (...texts: string[]) => ({ content: texts.map((text) => ({ type: "text", text })) });

  it("keeps the line written before a JSON payload", () => {
    expect(toolOutputOf(mcp("[api_call status=404]", '{"message":"Not Found"}'))).toBe(
      '[api_call status=404]\n{\n  "message": "Not Found"\n}',
    );
  });

  it("puts each block on its own line", () => {
    expect(toolOutputOf(mcp("[api_call status=200]", "plain body"))).toBe(
      "[api_call status=200]\nplain body",
    );
  });

  it("reads a lone block as its payload", () => {
    expect(toolOutputOf(mcp('{"rows":3}'))).toEqual({ rows: 3 });
    expect(toolOutputOf(mcp("[api_call status=204]"))).toBe("[api_call status=204]");
  });

  it("leaves out the model's budget note", () => {
    const { content } = mcp('{"rows":3}');
    expect(
      toolOutputOf({ content: [...content, turnBudgetNoteBlock("[turn budget] 7m")] }),
    ).toEqual({
      rows: 3,
    });
  });
});
