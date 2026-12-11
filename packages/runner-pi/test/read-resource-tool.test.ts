// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { CallToolResult } from "@appstrate/mcp-transport";
import {
  READ_RESOURCE_TOOL,
  largeResultFinisher,
  readResourceToolFactory,
  type ReadResourceToolOptions,
} from "../src/read-resource-tool.ts";
import {
  DEFAULT_INLINE_OUTPUT_TOKENS,
  createLargeResultStore,
  type LargeResultOwner,
} from "../src/large-result/index.ts";
import { memoryWorkspace } from "./memory-workspace.ts";

interface Registered {
  name: string;
  description: string;
  parameters: { properties: Record<string, unknown>; required: string[] };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
}

function register(options: ReadResourceToolOptions): Registered {
  let registered: Registered | undefined;
  readResourceToolFactory(options)({
    registerTool: (tool: Registered) => (registered = tool),
  } as never);
  return registered!;
}

const owner: LargeResultOwner = { orgId: "org_1", spaceId: "spc_1", kind: "run", id: "run_1" };
const ctx = { toolCallId: "call_1", integrationId: "@acme/api" };

describe("readResourceToolFactory with a resolver", () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const tool = register({
    description: "Read a skill's file.",
    resolve: async (uri) => (uri === "skill://doc" ? { text, mimeType: "text/markdown" } : null),
  });

  it("is read_resource, taking a URI and a range or a pattern", () => {
    expect(tool.name).toBe(READ_RESOURCE_TOOL);
    expect(Object.keys(tool.parameters.properties)).toEqual(["uri", "offset", "limit", "pattern"]);
    expect(tool.parameters.required).toEqual(["uri"]);
  });

  it("returns the position to continue from, then the text", async () => {
    const result = (await tool.execute("c", { uri: "skill://doc", offset: 0, limit: 20 })) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      uri: "skill://doc",
      unit: "characters",
      offset: 0,
      next_offset: 14,
      total_size: text.length,
    });
    expect(result.content[1]!.text).toBe("line 0\nline 1\n");
  });

  it("lists the lines matching a pattern", async () => {
    const result = (await tool.execute("c", { uri: "skill://doc", pattern: "line 4" })) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ match_count: 11 });
    expect(result.content[1]!.text.split("\n")[0]).toBe("5:28: line 4");
  });

  it("fails on an unknown URI and on an invalid request", async () => {
    await expect(tool.execute("c", { uri: "skill://other" })).rejects.toThrow(
      "Resource not found: skill://other",
    );
    await expect(tool.execute("c", { uri: "" })).rejects.toThrow(
      "`uri` must be a non-empty string",
    );
    await expect(tool.execute("c", { uri: "skill://doc", limit: 0 })).rejects.toThrow("`limit`");
    await expect(tool.execute("c", { uri: "skill://doc", offset: 10_000 })).rejects.toThrow(
      "past the end",
    );
  });
});

describe("readResourceToolFactory with a renderer", () => {
  it("takes only a URI and returns what the caller rendered", async () => {
    const tool = register({
      description: "Read it.",
      uriDescription: "The URI.",
      render: async (uri, toolCallId) => ({
        content: [{ type: "text", text: `${uri} for ${toolCallId}` }],
        details: { uri },
      }),
    });
    expect(tool.description).toBe("Read it.");
    expect(Object.keys(tool.parameters.properties)).toEqual(["uri"]);
    expect(await tool.execute("call_9", { uri: "skill://a" })).toEqual({
      content: [{ type: "text", text: "skill://a for call_9" }],
      details: { uri: "skill://a" },
    });
  });
});

describe("largeResultFinisher", () => {
  it("names a 2 MB binary resource by media type and size, never its bytes", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const bytes = new Uint8Array(2 * 1024 * 1024).fill(7);
    const result: CallToolResult = {
      content: [
        {
          type: "resource",
          resource: {
            uri: "api-call://x/response",
            mimeType: "application/octet-stream",
            blob: bytes.toBase64(),
          },
        },
      ],
    };
    const finished = await finish(result, ctx);
    expect(finished.content).toEqual([
      {
        type: "text",
        text:
          "[Binary content (application/octet-stream, 2097152 bytes) not shown: this run has no " +
          "workspace to keep it.]",
      },
    ]);
  });

  it("passes a result within budget through the MCP adapter", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const result: CallToolResult = { content: [{ type: "text", text: "ok" }] };
    expect(await finish(result, ctx)).toEqual({ content: [{ type: "text", text: "ok" }] } as never);
  });

  it("turns text above the inline cap into a link the read tool serves to its owner only", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const large = JSON.stringify({ rows: "r".repeat(DEFAULT_INLINE_OUTPUT_TOKENS * 4) });
    const finished = await finish({ content: [{ type: "text", text: large }] }, ctx);
    expect(finished.content).toHaveLength(1);
    const notice = (finished.content[0] as { text: string }).text;
    expect(notice).toContain(READ_RESOURCE_TOOL);
    const uri = /appstrate:\/\/tool-output\/run_1\/[A-Z0-9]+/.exec(notice)![0];

    const tool = register({
      description: "Read a large tool result.",
      resolve: async (u) => store.read(owner, u),
    });
    const first = (await tool.execute("c", { uri })) as { content: Array<{ text: string }> };
    expect(JSON.parse(first.content[0]!.text)).toMatchObject({ total_size: large.length });
    expect(large.startsWith(first.content[1]!.text)).toBe(true);
    expect(store.read({ ...owner, id: "run_2" }, uri)).toBeNull();
  });

  it("budgets an embedded text resource like text", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const finished = await finish(
      {
        content: [
          { type: "text", text: "file:" },
          {
            type: "resource",
            resource: { uri: "gh://a.txt", text: "t".repeat(DEFAULT_INLINE_OUTPUT_TOKENS * 4) },
          },
        ],
      },
      ctx,
    );
    expect((finished.content[0] as { text: string }).text).toBe("file:");
    expect((finished.content[1] as { text: string }).text).toContain(
      "appstrate://tool-output/run_1/",
    );
    expect(store.bytesUsed()).toBe(DEFAULT_INLINE_OUTPUT_TOKENS * 4);
  });

  it("never spills an error: it is cut and fails the call", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const error = "e".repeat(DEFAULT_INLINE_OUTPUT_TOKENS * 4);
    await expect(
      finish({ content: [{ type: "text", text: error }], isError: true }, ctx),
    ).rejects.toThrow("error output over the inline cap");
    expect(store.bytesUsed()).toBe(0);
  });

  it("leaves a link to another server as its pointer", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const finished = await finish(
      { content: [{ type: "resource_link", uri: "drive://file/1", name: "report" }] },
      ctx,
    );
    expect(finished.content).toEqual([
      { type: "text", text: "[resource drive://file/1 (report)]" },
    ]);
  });
});

describe("largeResultFinisher with a workspace", () => {
  const finisher = (port = memoryWorkspace()) => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const events: unknown[] = [];
    const finish = largeResultFinisher(store.open(owner), {
      workspace: { port, runId: "run_1", emit: (e) => void events.push(e) },
    });
    return { port, store, events, finish };
  };

  it("copies text above the inline cap into resources/ and gives the model its path", async () => {
    const { port, events, finish } = finisher();
    const large = JSON.stringify({ rows: "r".repeat(DEFAULT_INLINE_OUTPUT_TOKENS * 4) });
    const finished = await finish({ content: [{ type: "text", text: large }] }, ctx);

    const written = [...port.files.keys()];
    expect(written).toHaveLength(1);
    expect(written[0]!.startsWith("resources/call_1-")).toBe(true);
    expect(port.text(written[0]!)).toBe(large);
    const text = finished.content.map((b) => (b as { text?: string }).text ?? "").join("\n");
    expect(text).toContain(written[0]!);
    expect(text).not.toContain(READ_RESOURCE_TOOL);
    expect(events).toHaveLength(1);
  });

  it("copies a binary resource into the workspace instead of naming it unseen", async () => {
    const { port, finish } = finisher();
    const bytes = new Uint8Array(4096).fill(7);
    const finished = await finish(
      {
        content: [
          {
            type: "resource",
            resource: {
              uri: "api-call://x/response",
              mimeType: "application/octet-stream",
              blob: bytes.toBase64(),
            },
          },
        ],
      },
      ctx,
    );
    const written = [...port.files.keys()];
    expect(written).toHaveLength(1);
    expect(port.files.get(written[0]!)).toEqual(bytes);
    expect(JSON.stringify(finished.content)).toContain(written[0]!);
  });

  it("passes a result within budget through, writing nothing", async () => {
    const { port, finish } = finisher();
    expect(await finish({ content: [{ type: "text", text: "ok" }] }, ctx)).toEqual({
      content: [{ type: "text", text: "ok" }],
    } as never);
    expect(port.files.size).toBe(0);
  });

  it("still never spills an error", async () => {
    const { port, finish } = finisher();
    await expect(
      finish(
        {
          content: [{ type: "text", text: "e".repeat(DEFAULT_INLINE_OUTPUT_TOKENS * 4) }],
          isError: true,
        },
        ctx,
      ),
    ).rejects.toThrow("error output over the inline cap");
    expect(port.files.size).toBe(0);
  });

  it("leaves a link to another server as its pointer", async () => {
    const { port, finish } = finisher();
    const finished = await finish(
      { content: [{ type: "resource_link", uri: "drive://file/1", name: "report" }] },
      ctx,
    );
    expect(finished.content).toEqual([
      { type: "text", text: "[resource drive://file/1 (report)]" },
    ]);
    expect(port.files.size).toBe(0);
  });
});
