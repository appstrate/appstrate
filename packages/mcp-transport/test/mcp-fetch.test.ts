// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { mcpFetch, mcpMethodOf } from "../src/index.ts";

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

describe("mcpMethodOf", () => {
  it("reads the method of a request or a notification", () => {
    expect(mcpMethodOf('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')).toBe("tools/list");
    expect(mcpMethodOf('{"jsonrpc":"2.0","method":"notifications/initialized"}')).toBe(
      "notifications/initialized",
    );
  });

  it("is undefined for no body, a non-string body, one that is not JSON or carries no method", () => {
    for (const body of [
      undefined,
      new Uint8Array([123, 125]),
      "tools/call",
      "null",
      "[]",
      '{"method":3}',
      '{"jsonrpc":"2.0","id":1,"result":{}}',
    ]) {
      expect(mcpMethodOf(body)).toBeUndefined();
    }
  });
});
