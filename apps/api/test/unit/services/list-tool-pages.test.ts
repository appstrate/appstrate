// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { createMcpHttpClient } from "@appstrate/mcp-transport";
import { handlerFetch, legacyMcpHandler } from "@appstrate/mcp-transport/testing";
import { listToolPages } from "../../../src/services/credential-proxy/mcp-over-proxy.ts";

let hosts = 0;

/** What is read of a server answering `page(cursor, nth)`, and each cursor it was asked. */
async function listed(
  page: (cursor: string | undefined, nth: number) => { names: string[]; nextCursor?: string },
) {
  const base = legacyMcpHandler();
  const asked: (string | undefined)[] = [];
  const client = await createMcpHttpClient(`http://pages-${++hosts}.test.invalid/mcp`, {
    fetch: handlerFetch(async (request) => {
      const text = request.method === "POST" ? await request.clone().text() : "{}";
      const { id, method, params } = JSON.parse(text) as {
        id?: number;
        method?: string;
        params?: { cursor?: string };
      };
      if (method !== "tools/list") return base(request);
      const { names, ...rest } = page(params?.cursor, asked.length);
      asked.push(params?.cursor);
      const tools = names.map((name) => ({ name, inputSchema: { type: "object" } }));
      return Response.json({ jsonrpc: "2.0", id, result: { tools, ...rest } });
    }),
  });
  try {
    const { tools, truncated } = await listToolPages(
      client,
      new AbortController().signal,
      "@acme/pages",
    );
    return { names: tools.map((tool) => tool.name), truncated, asked };
  } finally {
    await client.close();
  }
}

describe("listToolPages", () => {
  it("reads the page an empty cursor names", async () => {
    const read = await listed((cursor) =>
      cursor === undefined ? { names: ["a"], nextCursor: "" } : { names: ["b"] },
    );
    expect(read).toEqual({ names: ["a", "b"], truncated: false, asked: [undefined, ""] });
  });

  it("takes a list as whole when its empty cursor only repeats it", async () => {
    const read = await listed(() => ({ names: ["a"], nextCursor: "" }));
    expect(read).toEqual({ names: ["a"], truncated: false, asked: [undefined, ""] });
  });

  it("reads once a list whose last page names the first again", async () => {
    // The empty cursor names the first page, as no cursor does.
    const read = await listed((cursor) => {
      const at = Number(cursor || 0);
      return { names: [`t${at}`], nextCursor: at < 2 ? String(at + 1) : "" };
    });
    expect(read).toEqual({
      names: ["t0", "t1", "t2"],
      truncated: false,
      asked: [undefined, "1", "2", ""],
    });
  });

  it("stops at a cursor answering itself while the list goes on, and says it is cut", async () => {
    const read = await listed((_cursor, nth) => ({ names: [`t${nth}`], nextCursor: "" }));
    expect(read).toEqual({ names: ["t0", "t1"], truncated: true, asked: [undefined, ""] });
  });

  it("stops at 20 pages, and says the list is cut", async () => {
    const read = await listed((_cursor, nth) => ({ names: [], nextCursor: String(nth) }));
    expect(read.asked).toHaveLength(20);
    expect(read.truncated).toBe(true);
  });
});
