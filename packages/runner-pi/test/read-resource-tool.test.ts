// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { UPSTREAM_META_KEY, type CallToolResult } from "@appstrate/mcp-transport";
import {
  READ_RESOURCE_TOOL,
  largeResultFinisher,
  linkLargeToolResult,
  readResourceToolFactory,
  type ReadResourceToolOptions,
} from "../src/read-resource-tool.ts";
import { createLargeResultStore, type LargeResultOwner } from "../src/large-result/index.ts";
import { estimateTokens } from "@appstrate/core/token-budget";
import { INLINE_CAP_TOKENS } from "../src/large-result/token-budget.ts";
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
    toolBudget: null,
    hasWorkspace: false,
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

  it("tells, on an unknown URI, what it reads and how the loop's other files are read", async () => {
    const refusal = (hasWorkspace: boolean) =>
      register({ description: "Read.", resolve: async () => null, toolBudget: null, hasWorkspace })
        .execute("c", { uri: "notes.txt" })
        .then(
          () => "",
          (err: Error) => err.message,
        );
    const [without, within] = [await refusal(false), await refusal(true)];
    for (const message of [without, within]) {
      expect(message).toContain("Resource not found: notes.txt");
      expect(message).toContain("only a URI you were given");
      expect(message).toContain("do not try variants");
    }
    expect(without).toContain("You have no workspace");
    expect(within).toContain("read with the tools of that workspace");
  });

  it("tells, on a large-result link the loop does not hold, to call the tool again", async () => {
    for (const hasWorkspace of [false, true]) {
      const reader = register({
        description: "Read.",
        resolve: async () => null,
        toolBudget: null,
        hasWorkspace,
      });
      for (const id of ["run_0/01HZX0Q3ABCDEFGHJKMNPQRSTV", `run_1/${crypto.randomUUID()}`, ""]) {
        const uri = `appstrate://tool-output/${id}`;
        const read = reader.execute("c", { uri });
        await expect(read).rejects.toThrow(`${uri} is not available`);
        await expect(read).rejects.toThrow("only calling its tool again");
      }
    }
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

describe("readResourceToolFactory with a resolver and a renderer", () => {
  const turn: LargeResultOwner = { kind: "chat", orgId: "org_1", userId: "usr_1", id: "turn_1" };
  const lines = Array.from({ length: 4000 }, (_, i) => `row ${i}`).join("\n");
  const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
  const budget = store.open(turn);
  const { result: linked } = linkLargeToolResult(
    { content: [{ type: "text", text: lines }] },
    budget,
    "@acme/api",
  );
  const notice = (linked.content[0] as { text: string }).text;
  const uri = /kept at (\S+?)\./.exec(notice)![1]!;
  const rendered: string[] = [];
  const tool = register({
    description: "Read it.",
    uriDescription: "The URI.",
    resolve: async (asked) => store.read(turn, asked),
    toolBudget: budget.tokenBudget,
    render: async (asked) => {
      rendered.push(asked);
      return { content: [{ type: "text", text: `rendered ${asked}` }], details: { uri: asked } };
    },
  });
  const texts = (result: unknown) =>
    (result as { content: Array<{ text: string }> }).content.map((c) => c.text);

  it("takes a range and a pattern", () => {
    expect(Object.keys(tool.parameters.properties)).toEqual(["uri", "offset", "limit", "pattern"]);
  });

  it("reads a kept result by range and by pattern, without rendering it", async () => {
    expect(notice).toContain(`Read it with ${READ_RESOURCE_TOOL}`);
    const range = texts(await tool.execute("c1", { uri, offset: 0, limit: 12 }));
    expect(JSON.parse(range[0]!)).toMatchObject({ uri, offset: 0, total_size: lines.length });
    expect(range[1]).toBe("row 0\nrow 1\n");
    const found = texts(await tool.execute("c2", { uri, pattern: "row 3999" }));
    expect(JSON.parse(found[0]!)).toMatchObject({ match_count: 1 });
    expect(found[1]).toContain("row 3999");
    expect(rendered).toEqual([]);
  });

  it("renders a URI the resolver does not serve, read whole", async () => {
    expect(texts(await tool.execute("c3", { uri: "skill://doc/SKILL.md" }))).toEqual([
      "rendered skill://doc/SKILL.md",
    ]);
    expect(rendered).toEqual(["skill://doc/SKILL.md"]);
  });

  it("records the text of every read on the loop's budget, the last one never refused", async () => {
    budget.tokenBudget.startTurn(10);
    let read = 0;
    for (const asked of [uri, uri, "skill://doc/SKILL.md"]) {
      for (const text of texts(await tool.execute("c5", { uri: asked }))) {
        read += estimateTokens(text);
      }
    }
    expect(read).toBeGreaterThan(2 * INLINE_CAP_TOKENS);
    expect(budget.tokenBudget.turnTokens()).toBe(read);
    rendered.length = 0;
  });

  it("refuses a range or a pattern on a URI it renders, without rendering it", async () => {
    rendered.length = 0;
    for (const range of [{ offset: 0 }, { limit: 10 }, { pattern: "x" }]) {
      await expect(tool.execute("c4", { uri: "skill://doc/SKILL.md", ...range })).rejects.toThrow(
        "skill://doc/SKILL.md is read whole",
      );
    }
    expect(rendered).toEqual([]);
  });
});

describe("linkLargeToolResult", () => {
  it("keeps a large text and gives the same link notice the finisher gives", async () => {
    const large = "y".repeat(INLINE_CAP_TOKENS * 8);
    const result: CallToolResult = { content: [{ type: "text", text: large }] };
    const linkStore = createLargeResultStore({ maxBytesPerOwner: 1 << 22, maxTotalBytes: 1 << 22 });
    const { result: linked } = linkLargeToolResult(result, linkStore.open(owner), "@acme/api");
    const finishStore = createLargeResultStore({
      maxBytesPerOwner: 1 << 22,
      maxTotalBytes: 1 << 22,
    });
    const finished = await largeResultFinisher(finishStore.open(owner))(result, ctx);
    const linkText = (linked.content[0] as { text: string }).text;
    expect(linked.content).toHaveLength(1);
    expect(linkText).toMatch(/^\[Result too large to show inline, kept at appstrate:\/\//);
    const withoutUri = (text: string) => text.replaceAll(/appstrate:\/\/\S+?(?=[."])/g, "<uri>");
    expect(withoutUri(linkText)).toBe(withoutUri((finished.content[0] as { text: string }).text));
  });
});

describe("largeResultFinisher", () => {
  it("cuts an error's embedded texts as one, whatever their number, and names each", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 22, maxTotalBytes: 1 << 22 });
    const finish = largeResultFinisher(store.open(owner));
    const failure = (count: number, size: number): CallToolResult => ({
      isError: true,
      content: [
        { type: "text", text: "Read failed." },
        ...Array.from({ length: count }, (_, i) => ({
          type: "resource" as const,
          resource: { uri: `log://${i}`, text: "e".repeat(size) },
        })),
      ],
    });
    const messageOf = (result: CallToolResult) =>
      finish(result, ctx).then(
        () => "",
        (err: Error) => err.message,
      );
    for (const large of [failure(1, 1 << 20), failure(64, 1 << 14)]) {
      const message = await messageOf(large);
      expect(message.startsWith("Read failed.\n[resource log://0\neee")).toBe(true);
      expect(message).toContain("error output over the inline cap");
      expect(estimateTokens(message)).toBeLessThanOrEqual(INLINE_CAP_TOKENS);
    }
    expect(await messageOf(failure(1, 3))).toBe("Read failed.\n[resource log://0\neee]");
    expect(store.bytesUsed()).toBe(0);
  });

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
          "[Binary content (application/octet-stream, 2097152 bytes) not shown, as there is no " +
          "workspace here to keep it; ask for a text format if the source has one.]",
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
    const large = JSON.stringify({ rows: "r".repeat(INLINE_CAP_TOKENS * 4) });
    const finished = await finish({ content: [{ type: "text", text: large }] }, ctx);
    expect(finished.content).toHaveLength(1);
    const notice = (finished.content[0] as { text: string }).text;
    expect(notice).toContain(READ_RESOURCE_TOOL);
    const uri = /appstrate:\/\/tool-output\/run_1\/[0-9a-f-]+/.exec(notice)![0];

    const tool = register({
      description: "Read a large tool result.",
      resolve: async (u) => store.read(owner, u),
      toolBudget: null,
      hasWorkspace: false,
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
            resource: { uri: "gh://a.txt", text: "t".repeat(INLINE_CAP_TOKENS * 4) },
          },
        ],
      },
      ctx,
    );
    expect((finished.content[0] as { text: string }).text).toBe("file:");
    expect((finished.content[1] as { text: string }).text).toContain(
      "appstrate://tool-output/run_1/",
    );
    expect(store.bytesUsed()).toBe(INLINE_CAP_TOKENS * 4);
  });

  it("never spills an error: it is cut and fails the call", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const finish = largeResultFinisher(store.open(owner));
    const error = "e".repeat(INLINE_CAP_TOKENS * 4);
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
    const finish = largeResultFinisher(store.open(owner), {
      workspace: { port },
    });
    return { port, store, finish };
  };

  it("copies text above the inline cap into resources/ and gives the model its path", async () => {
    const { port, finish } = finisher();
    const large = JSON.stringify({ rows: "r".repeat(INLINE_CAP_TOKENS * 4) });
    const finished = await finish({ content: [{ type: "text", text: large }] }, ctx);

    const written = [...port.files.keys()];
    expect(written).toHaveLength(1);
    expect(written[0]!.startsWith("resources/call_1-")).toBe(true);
    expect(port.text(written[0]!)).toBe(large);
    const text = finished.content.map((b) => (b as { text?: string }).text ?? "").join("\n");
    expect(text).toContain(written[0]!);
    expect(text).not.toContain(READ_RESOURCE_TOOL);
  });

  it("keeps an api_call's status line and truncation notice inline, out of the file its large body goes to", async () => {
    const { port, finish } = finisher();
    const large = JSON.stringify({ rows: "r".repeat(INLINE_CAP_TOKENS * 4) });
    const finished = await finish(
      {
        content: [{ type: "text", text: large }],
        _meta: { [UPSTREAM_META_KEY]: { status: 200, headers: {}, truncated: true } },
      },
      { ...ctx, servesApiCalls: true },
    );
    expect(finished.content[0]).toEqual({
      type: "text",
      text: "[api_call status=200]\n[response truncated by the proxy's size limit]",
    });
    expect(port.text([...port.files.keys()][0]!)).toBe(large);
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
          content: [{ type: "text", text: "e".repeat(INLINE_CAP_TOKENS * 4) }],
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
