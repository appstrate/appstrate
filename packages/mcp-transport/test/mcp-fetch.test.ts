// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { mcpFetch, mcpRequestOf } from "../src/index.ts";

describe("mcpFetch", () => {
  it("hands the URL and init to the sender", async () => {
    const seen: Array<[string | URL, RequestInit | undefined]> = [];
    const fetchLike = mcpFetch(async (url, init) => {
      seen.push([url, init]);
      return new Response("ok");
    });
    const init = { method: "POST", body: "{}" };
    expect(await (await fetchLike("https://mcp.example.com/mcp", init)).text()).toBe("ok");
    expect(seen).toEqual([["https://mcp.example.com/mcp", init]]);
  });

  it("refuses a Request, whose method and body the sender would not see", async () => {
    let sent = 0;
    const fetchLike = mcpFetch(async () => {
      sent += 1;
      return new Response();
    });
    await expect(
      fetchLike(new Request("https://mcp.example.com/mcp", { method: "POST", body: "{}" })),
    ).rejects.toThrow("an MCP fetch takes a URL, not a Request");
    expect(sent).toBe(0);
  });
});

describe("mcpRequestOf", () => {
  const req = (method: string, params?: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

  it("tells an operation from the session's own messages", () => {
    expect(mcpRequestOf(req("tools/list"))).toEqual({ method: "tools/list", operation: true });
    expect(mcpRequestOf(req("initialize"))).toEqual({ method: "initialize", operation: false });
    expect(mcpRequestOf(req("notifications/initialized"))).toEqual({
      method: "notifications/initialized",
      operation: false,
    });
  });

  it("names the tool of a tools/call, and only of it", () => {
    expect(mcpRequestOf(req("tools/call", { name: "search" }))).toEqual({
      method: "tools/call",
      toolName: "search",
      operation: true,
    });
    for (const params of [undefined, null, {}, { name: 3 }]) {
      expect(mcpRequestOf(req("tools/call", params))).toEqual({
        method: "tools/call",
        operation: true,
      });
    }
    expect(mcpRequestOf(req("prompts/get", { name: "greet" }))).toEqual({
      method: "prompts/get",
      operation: false,
    });
  });

  it("is no body, a non-string body, one that is not JSON or carries no method", () => {
    for (const body of [
      undefined,
      new Uint8Array([123, 125]),
      "tools/call",
      "null",
      "[]",
      '{"jsonrpc":"2.0","id":1,"result":{}}',
    ]) {
      expect(mcpRequestOf(body)).toBeUndefined();
    }
  });
});
