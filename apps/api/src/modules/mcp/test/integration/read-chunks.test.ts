// SPDX-License-Identifier: Apache-2.0

/**
 * The `read` tool serves a text file through the shared chunk reader: a file over the embedded
 * limit returns a chunk with the offset to continue from, any text file can be read by range or
 * by pattern, and a small file read without either is still one embedded resource.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import { DEFAULT_CHUNK_CHARS } from "@appstrate/runner-pi/large-result";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { createFileFromStream } from "../../../../services/files.ts";
import mcpModule from "../../index.ts";

const app = getTestApp();
await registerTestPlatformApp();

describe("read of a text file in chunks", () => {
  let ctx: TestContext;

  async function storeFile(content: string, name: string, mime: string): Promise<string> {
    const runId = `run_${crypto.randomUUID()}`;
    await db.insert(runs).values({
      id: runId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
      userId: ctx.user.id,
    });
    const { row } = await createFileFromStream(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      runId,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name, mime, body: new Blob([content]).stream() },
    );
    return `appfile://${row.id}`;
  }

  async function read(args: Record<string, unknown>) {
    const res = await app.request(`/api/mcp/o/${ctx.orgId}/s/${ctx.defaultSpaceId}`, {
      method: "POST",
      headers: {
        Cookie: ctx.cookie,
        "X-Org-Id": ctx.orgId,
        "content-type": "application/json",
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read", arguments: args },
      }),
    });
    const envelope = JSON.parse(await res.text()) as JsonRpcEnvelope;
    return envelope.result as {
      content: Array<{ type: string; text?: string; resource?: { text?: string } }>;
      isError?: boolean;
    };
  }

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "mcpreadchunks" });
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
  });

  it("returns a chunk of a text file over the embedded limit, and continues from its offset", async () => {
    const lines = Array.from({ length: 60_000 }, (_, i) => `row ${i} ${"-".repeat(20)}`);
    const content = lines.join("\n");
    expect(content.length).toBeGreaterThan(RESOURCE_TEXT_MAX_BYTES);
    const uri = await storeFile(content, "big.log", "text/plain");

    const first = await read({ uri });
    expect(first.isError).toBe(false);
    expect(first.content.map((block) => block.type)).toEqual(["text", "text"]);
    const summary = JSON.parse(first.content[0]!.text!) as Record<string, unknown>;
    expect(summary).toMatchObject({
      uri,
      unit: "characters",
      offset: 0,
      total_size: content.length,
    });
    const nextOffset = summary.next_offset as number;
    expect(nextOffset).toBeGreaterThan(DEFAULT_CHUNK_CHARS / 2);
    expect(first.content[1]!.text).toBe(content.slice(0, nextOffset));

    const second = await read({ uri, offset: nextOffset, limit: 100 });
    expect(JSON.parse(second.content[0]!.text!)).toMatchObject({ offset: nextOffset });
    expect(content.slice(nextOffset).startsWith(second.content[1]!.text!)).toBe(true);
  });

  it("lists the lines of a large file that contain a pattern", async () => {
    const lines = Array.from({ length: 60_000 }, (_, i) => `row ${i} ${"-".repeat(20)}`);
    const uri = await storeFile(lines.join("\n"), "big.log", "text/plain");
    const found = await read({ uri, pattern: "row 59999 " });
    expect(JSON.parse(found.content[0]!.text!)).toMatchObject({
      pattern: "row 59999 ",
      match_count: 1,
      next_offset: null,
    });
    expect(found.content[1]!.text).toMatch(/^60000:\d+: row 59999 -{20}$/);
  });

  it("embeds a small file read whole, and reads it by range when asked", async () => {
    const uri = await storeFile("alpha\nbeta\n", "small.txt", "text/plain");
    const whole = await read({ uri });
    expect(whole.content).toHaveLength(1);
    expect(whole.content[0]!.type).toBe("resource");
    expect(whole.content[0]!.resource?.text).toBe("alpha\nbeta\n");

    const ranged = await read({ uri, offset: 6 });
    expect(ranged.content[1]!.text).toBe("beta\n");
  });

  it("refuses an invalid range and a range over a binary file", async () => {
    const uri = await storeFile("alpha", "small.txt", "text/plain");
    const past = await read({ uri, offset: 99 });
    expect(past.isError).toBe(true);
    expect(past.content[0]!.text).toContain("invalid_argument");
    expect(past.content[0]!.text).toContain("past the end");

    const binary = await storeFile("\u0000\u0001", "blob.bin", "application/octet-stream");
    const refused = await read({ uri: binary, pattern: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("text file only");
  });
});
