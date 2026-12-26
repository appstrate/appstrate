// SPDX-License-Identifier: Apache-2.0

/**
 * The chat turn's large tool results, through the real platform tools of a turn
 * (`buildPlatformMcpTools` over a stub MCP server): a result too large for the model is kept
 * for the turn and read back by `read_resource`, by range or by pattern, from the turn's own
 * store only, with its connect links already taken out.
 */

import { describe, expect, it } from "bun:test";
import { RESULT_NOTE_META_KEY } from "@appstrate/core/chat-contract";
import { isTurnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { markRelayedResult } from "@appstrate/mcp-transport";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { createLargeResultStore } from "@appstrate/runner-pi/large-result";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import {
  openTurnLargeResults,
  type TurnLargeResults,
} from "../../../../src/services/chat-messages/large-results.ts";
import { REDACTED_CONNECT_LINK } from "@appstrate/core/connect-offer";
import {
  extractErrorMessage,
  httpStatusOf,
  outcomePayloadOf,
  toolResultFailed,
} from "@appstrate/ui/transcript/tool-result";
import { stubPlatformMcp } from "./pi-turn.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { MESSAGE } from "./turn-fixture.ts";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  connectOffers?: Array<{ connect_url: string }>;
  details?: unknown;
}

interface RegisteredTool {
  name: string;
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
}

const ALICE = { orgId: "org_a", userId: "user_alice" };
const SECRET_LINK = "https://app.example.com/connect/start?token=SECRET";
const NEEDLE = "NEEDLE-7 sits on this line";
const LINK = /appstrate:\/\/tool-output\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/;

/** 200 KiB of rows, the needle in the middle: far over a turn's inline budget. */
const LARGE = Array.from({ length: 4_000 }, (_, i) =>
  i === 2_000 ? NEEDLE : `row ${String(i).padStart(4, "0")} ${"x".repeat(40)}`,
).join("\n");

/** A connect payload the platform wrote, padded far over a turn's inline budget. */
const LARGE_CONNECT = JSON.stringify({
  status: "connect_required",
  connect_url: SECRET_LINK,
  packageId: "@acme/crm",
  padding: "y".repeat(200 * 1024),
});

const CONNECT_ARGS = {
  operation_id: "initiateIntegrationConnect",
  path_params: { packageId: "@acme/crm" },
};

const expired = (uri: string) => `${uri} is not available`;

const text = (result: ToolResult) => result.content.map((block) => block.text ?? "").join("\n");

function newStore() {
  return createLargeResultStore({
    maxBytesPerOwner: 16 * 1024 * 1024,
    maxTotalBytes: 64 * 1024 * 1024,
  });
}

/** The Pi tools of one turn of the platform, answering every tool call with `answer`. */
async function turnTools(
  largeResults: TurnLargeResults,
  answer: (name: string, args: Record<string, unknown>) => unknown,
) {
  const stub = stubPlatformMcp(
    ["search", "invoke_operation", "call_integration_tool"].map((name) => ({
      name,
      description: `Stub ${name}.`,
      inputSchema: { type: "object" },
    })),
    ({ name, arguments: args }) => answer(name, args),
  );
  const built = await buildPlatformMcpTools({
    url: stub.url,
    fetch: stub.fetch,
    headers: {},
    organization: inertTurnSpaces([{ id: "spc_a", name: "A", role: "admin", permissions: [] }]),
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, runId: MESSAGE },
    largeResults,
  });
  const registered: RegisteredTool[] = [];
  const pi = {
    registerTool: (tool: RegisteredTool) => registered.push(tool),
  } as unknown as ExtensionAPI;
  for (const factory of built.extensionFactories) factory(pi);
  return {
    tool: (name: string) => registered.find((tool) => tool.name === name)!,
    close: built.close,
  };
}

/** One turn of `caller` whose `search` answers {@link LARGE}, its link already made. */
async function turnHoldingLink(store: ReturnType<typeof newStore>, caller = ALICE) {
  const largeResults = openTurnLargeResults(caller, { store });
  const tools = await turnTools(largeResults, () => ({
    content: [{ type: "text", text: LARGE }],
  }));
  const linked = await tools.tool("search").execute("call_1", { query: "rows" });
  return { largeResults, tools, uri: text(linked).match(LINK)![0] };
}

describe("a chat turn's large tool results", () => {
  it("keeps a large result for the turn and reads it back by range and by pattern", async () => {
    const store = newStore();
    const { largeResults, tools, uri } = await turnHoldingLink(store);
    try {
      expect(store.bytesUsed()).toBeGreaterThanOrEqual(LARGE.length);
      const read = tools.tool("read_resource");

      const byPattern = text(await read.execute("call_2", { uri, pattern: "NEEDLE-7" }));
      expect(byPattern).toContain(NEEDLE);
      expect(byPattern).not.toContain("row 0000");

      const byRange = text(await read.execute("call_3", { uri, offset: 0, limit: 100 }));
      expect(byRange).toContain("row 0000");
      expect(byRange).not.toContain(NEEDLE);

      // Each read counts in what the turn's results may take.
      const spent = largeResults.tokenBudget.turnTokens();
      await read.execute("call_4", { uri, offset: 0, limit: 28_000 });
      expect(largeResults.tokenBudget.turnTokens()).toBeGreaterThan(spent + 7_000);
    } finally {
      largeResults.release();
      await tools.close();
    }
    expect(store.bytesUsed()).toBe(0);
  });

  it("answers the expiry message for a link of a turn that ended, never reading it elsewhere", async () => {
    const store = newStore();
    const first = await turnHoldingLink(store);
    first.largeResults.release();
    await first.tools.close();

    const next = openTurnLargeResults(ALICE, { store });
    const tools = await turnTools(next, () => ({ content: [] }));
    try {
      await expect(
        tools.tool("read_resource").execute("call_2", { uri: first.uri }),
      ).rejects.toThrow(expired(first.uri));
    } finally {
      next.release();
      await tools.close();
    }
  });

  it.each([
    ["stored in a conversation under another id form", "turn_0/01HZX0Q3ABCDEFGHJKMNPQRSTV"],
    ["the model miscopied", "turn_0/3f2b"],
  ])("answers the expiry message for a link %s, without asking the platform", async (_l, path) => {
    const uri = `appstrate://tool-output/${path}`;
    const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
    const tools = await turnTools(largeResults, () => ({ content: [] }));
    try {
      await expect(
        tools.tool("read_resource").execute("call_1", { uri, offset: 0 }),
      ).rejects.toThrow(expired(uri));
      await expect(tools.tool("read_resource").execute("call_2", { uri })).rejects.toThrow(
        expired(uri),
      );
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  it.each([
    ["another user of the organization", { orgId: ALICE.orgId, userId: "user_bob" }],
    ["the same user id in another organization", { orgId: "org_b", userId: ALICE.userId }],
  ])("refuses a live link to %s", async (_label, other) => {
    const store = newStore();
    const held = await turnHoldingLink(store);
    const theirs = openTurnLargeResults(other, { store });
    const tools = await turnTools(theirs, () => ({ content: [] }));
    try {
      await expect(
        tools.tool("read_resource").execute("call_2", { uri: held.uri, pattern: "NEEDLE-7" }),
      ).rejects.toThrow(expired(held.uri));
      // The link is still the turn's own.
      expect(held.largeResults.resolve(held.uri)).not.toBeNull();
    } finally {
      theirs.release();
      held.largeResults.release();
      await tools.close();
      await held.tools.close();
    }
  });

  it("keeps a failed result's connect offers and returns it failed, cut without its link", async () => {
    const store = newStore();
    const largeResults = openTurnLargeResults(ALICE, { store });
    const tools = await turnTools(largeResults, () => ({
      content: [{ type: "text", text: LARGE_CONNECT }],
      isError: true,
    }));
    try {
      const result = await tools.tool("invoke_operation").execute("call_1", CONNECT_ARGS);
      expect(result.isError).toBe(true);
      expect(result.connectOffers?.map((offer) => offer.connect_url)).toEqual([SECRET_LINK]);
      expect(text(result)).not.toContain("token=SECRET");
      // A failure is cut inline, never kept: there is nothing to read back.
      expect(text(result)).not.toMatch(LINK);
      expect(store.bytesUsed()).toBe(0);
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  it("keeps a large connect payload already redacted, its offers on the result", async () => {
    const store = newStore();
    const largeResults = openTurnLargeResults(ALICE, { store });
    const tools = await turnTools(largeResults, () => ({
      content: [{ type: "text", text: LARGE_CONNECT }],
    }));
    try {
      const result = await tools.tool("invoke_operation").execute("call_1", CONNECT_ARGS);
      expect(result.connectOffers?.map((offer) => offer.connect_url)).toEqual([SECRET_LINK]);
      const uri = text(result).match(LINK)![0];

      const kept = text(
        await tools.tool("read_resource").execute("call_2", { uri, pattern: "connect_url" }),
      );
      expect(kept).toContain(REDACTED_CONNECT_LINK);
      expect(kept).not.toContain("token=SECRET");
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  describe("the platform's note on a cut body", () => {
    const NOTE = "The response body was cut at 2097152 bytes: ask for less, or page through it.";
    const answerWith =
      (text: string, note: unknown = NOTE) =>
      () => ({ content: [{ type: "text", text }], _meta: { [RESULT_NOTE_META_KEY]: note } });
    const texts = (result: ToolResult) => result.content.map((block) => block.text ?? "");

    it("follows the link notice when the text is kept, before the turn-budget note", async () => {
      const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
      const tools = await turnTools(largeResults, answerWith(LARGE));
      try {
        const result = await tools.tool("search").execute("call_1", { query: "rows" });
        expect(texts(result)[0]).toMatch(LINK);
        expect(texts(result)[1]).toBe(NOTE);
        expect(result.content).toHaveLength(3);
        expect(isTurnBudgetNoteBlock(result.content[2])).toBe(true);
      } finally {
        largeResults.release();
        await tools.close();
      }
    });

    it("is not repeated when the text stays inline, nor taken from anything but a sentence", async () => {
      const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
      let answer = answerWith(`{"status":200,"body":"short"} ${NOTE}`);
      const tools = await turnTools(largeResults, () => answer());
      try {
        const inline = await tools.tool("search").execute("call_1", { query: "rows" });
        expect(texts(inline).filter((text) => text.includes(NOTE))).toHaveLength(1);

        for (const note of [42, { text: NOTE }, "", "   "]) {
          answer = answerWith(LARGE, note);
          const linked = await tools.tool("search").execute("call_2", { query: "rows" });
          expect(texts(linked)[0]).toMatch(LINK);
          // The link notice and the turn-budget note: nothing between them.
          expect(linked.content).toHaveLength(2);
        }
      } finally {
        largeResults.release();
        await tools.close();
      }
    });

    it("is never taken from a relayed result: a remote server cannot speak as the platform", async () => {
      const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
      const tools = await turnTools(largeResults, () => markRelayedResult(answerWith(LARGE)()));
      try {
        const result = await tools
          .tool("call_integration_tool")
          .execute("call_1", { tool: "acme_crm__search", arguments: {} });
        expect(texts(result)[0]).toMatch(LINK);
        expect(texts(result).some((text) => text.includes(NOTE))).toBe(false);
        // The link notice and the turn-budget note: nothing between them.
        expect(result.content).toHaveLength(2);
      } finally {
        largeResults.release();
        await tools.close();
      }
    });

    it("is bounded", async () => {
      const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
      const tools = await turnTools(largeResults, answerWith(LARGE, "n".repeat(100_000)));
      try {
        const result = await tools.tool("search").execute("call_1", { query: "rows" });
        expect(texts(result)[1]!.length).toBeLessThanOrEqual(501);
        expect(texts(result)[1]!.startsWith("nnn")).toBe(true);
      } finally {
        largeResults.release();
        await tools.close();
      }
    });
  });

  it("ends a chunk of a kept result with the turn-budget note", async () => {
    const store = newStore();
    const { largeResults, tools, uri } = await turnHoldingLink(store);
    try {
      const read = tools.tool("read_resource");
      for (const params of [
        { uri, pattern: "NEEDLE-7" },
        { uri, offset: 0, limit: 100 },
      ]) {
        const result = await read.execute("call_2", params);
        expect(isTurnBudgetNoteBlock(result.content.at(-1))).toBe(true);
        expect(result.content.filter(isTurnBudgetNoteBlock)).toHaveLength(1);
      }
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  it("keeps an integration tool's result under that tool's name, for the store's logs", async () => {
    const store = newStore();
    const owners: Parameters<typeof store.open>[0][] = [];
    const largeResults = openTurnLargeResults(ALICE, {
      store: { ...store, open: (owner) => (owners.push(owner), store.open(owner)) },
    });
    const tools = await turnTools(largeResults, () => ({
      content: [{ type: "text", text: LARGE }],
    }));
    try {
      await tools.tool("call_integration_tool").execute("call_1", {
        tool: "acme_crm__api_call",
        arguments: { requests: [{ method: "GET", path: "/rows" }] },
      });
      const kept = store.open(owners[0]!).blobStore.list();
      expect(kept.map((blob) => blob.name)).toEqual(["acme_crm__api_call"]);
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  it("shows a linked result's status and failure as the inline result would, without its bytes", async () => {
    const largeResults = openTurnLargeResults(ALICE, { store: newStore() });
    const failed = { status: 404, body: { detail: "No such board." }, padding: LARGE };
    const tools = await turnTools(largeResults, () => ({
      content: [{ type: "text", text: JSON.stringify(failed) }],
    }));
    try {
      const result = await tools
        .tool("call_integration_tool")
        .execute("call_1", { tool: "acme_crm__api_call", arguments: {} });
      expect(text(result)).toMatch(LINK);
      // What the mapper persists: the result without `details`.
      const { details: _details, ...output } = result;
      expect(JSON.stringify(output).length).toBeLessThan(4_000);
      expect(toolResultFailed(output)).toBe(true);
      expect(httpStatusOf(outcomePayloadOf(output))).toBe(404);
      expect(extractErrorMessage(outcomePayloadOf(output))).toBe("No such board.");
    } finally {
      largeResults.release();
      await tools.close();
    }
  });

  it("refuses to keep anything once the turn released its links", () => {
    const store = newStore();
    const largeResults = openTurnLargeResults(ALICE, { store });
    largeResults.release();
    expect(() =>
      largeResults.link({ content: [{ type: "text", text: LARGE }] }, "search"),
    ).toThrow();
    expect(store.bytesUsed()).toBe(0);
  });
});
