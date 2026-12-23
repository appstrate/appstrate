// SPDX-License-Identifier: Apache-2.0

/**
 * The inline-or-spill decision on a whole MCP result, and the bound on an error a server throws.
 */

import { describe, expect, it } from "bun:test";
import { estimateTokens } from "@appstrate/core/token-budget";
import { ProtocolError } from "@appstrate/mcp-transport";
import { BlobStore } from "../../src/large-result/blob-store.ts";
import {
  INLINE_CAP_CHARS,
  INLINE_CAP_TOKENS,
  TURN_BUDGET_TOKENS,
  TokenBudget,
} from "../../src/large-result/token-budget.ts";
import { budgetMcpToolResult } from "../../src/large-result/tool-output-spill.ts";
import { boundUpstreamError } from "../../src/large-result/upstream-error.ts";

describe("budgetMcpToolResult", () => {
  const newStore = () => new BlobStore("run-test", { maxTotalBytes: 1024 * 1024 });
  const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  const RESOURCE = {
    type: "resource" as const,
    resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "embedded" },
  };
  const LINK = { type: "resource_link" as const, uri: "file:///b.txt", name: "b.txt" };

  /** The budget of a turn whose context is far from full. */
  const roomyBudget = () => {
    const budget = new TokenBudget();
    budget.startTurn(900_000, 64_000);
    return budget;
  };

  /** `text` is `original`'s head and tail around the cut marker, sized to the inline cap. */
  function expectCut(text: string, original: string, reason: string) {
    const marker = /\n\n\[… output cut: (\d+) characters removed \((.+)\) …\]\n\n/.exec(text);
    expect(marker).not.toBeNull();
    const keptHead = text.slice(0, marker!.index);
    const keptTail = text.slice(marker!.index + marker![0].length);
    expect(marker![2]).toBe(reason);
    expect(original.startsWith(keptHead)).toBe(true);
    expect(original.endsWith(keptTail)).toBe(true);
    expect(keptHead.length).toBeGreaterThan(0);
    expect(Number(marker![1])).toBe(original.length - keptHead.length - keptTail.length);
    // The whole delivered text, marker included, fits the cap.
    expect(estimateTokens(text)).toBeLessThanOrEqual(INLINE_CAP_TOKENS);
  }

  it("spills an oversized text result to the blob store as one resource_link", () => {
    const big = "line of a very large directory tree\n".repeat(1_000);
    const tokenBudget = roomyBudget();
    const blobStore = newStore();
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: big }] },
      {
        tokenBudget,
        blobStore,
      },
      "fs__dump",
    );
    expect(result.content).toHaveLength(1);
    const link = result.content[0] as { type: string; uri: string; name: string; mimeType: string };
    expect(link.type).toBe("resource_link");
    expect(link.name).toBe("fs__dump");
    expect(link.mimeType).toBe("text/plain");
    expect(new TextDecoder().decode(blobStore.read(link.uri)!.bytes)).toBe(big);
    // Spilled content never reached the context: nothing recorded.
    expect(tokenBudget.turnTokens()).toBe(0);
  });

  it("returns a small result untouched and records its tokens", () => {
    const tokenBudget = roomyBudget();
    const blobStore = newStore();
    const original = {
      content: [{ type: "text" as const, text: "small" }, IMAGE],
      structuredContent: { ok: true },
    };
    const result = budgetMcpToolResult(original, { tokenBudget, blobStore }, "fs__dump");
    expect(result.content).toEqual(original.content);
    expect(result.structuredContent).toEqual({ ok: true });
    expect(tokenBudget.turnTokens()).toBe(estimateTokens("small"));
    expect(blobStore.bytesUsed()).toBe(0);
  });

  it("budgets all text blocks together: many small blocks over the cap spill as one", () => {
    const blocks = Array.from({ length: 5_000 }, (_, i) => ({
      type: "text" as const,
      text: `entry-${i}`,
    }));
    const blobStore = newStore();
    const result = budgetMcpToolResult(
      { content: blocks },
      { tokenBudget: roomyBudget(), blobStore },
      "fs__dump",
    );
    expect(result.content).toHaveLength(1);
    const link = result.content[0] as { type: string; uri: string };
    expect(link.type).toBe("resource_link");
    expect(new TextDecoder().decode(blobStore.read(link.uri)!.bytes)).toBe(
      blocks.map((b) => b.text).join("\n"),
    );
  });

  it("keeps non-text blocks in order around the single resource_link", () => {
    const blobStore = newStore();
    const half = "x".repeat(20_000);
    const result = budgetMcpToolResult(
      {
        content: [
          IMAGE,
          { type: "text", text: half },
          RESOURCE,
          { type: "text", text: half },
          LINK,
        ],
      },
      { tokenBudget: roomyBudget(), blobStore },
      "fs__dump",
    );
    expect(result.content.map((b) => b.type)).toEqual([
      "image",
      "resource_link",
      "resource",
      "resource_link",
    ]);
    expect(result.content[0]).toEqual(IMAGE);
    expect(result.content[2]).toEqual(RESOURCE);
    expect(result.content[3]).toEqual(LINK);
    const spilled = result.content[1] as { uri: string };
    expect(new TextDecoder().decode(blobStore.read(spilled.uri)!.bytes)).toBe(`${half}\n${half}`);
  });

  it("labels several joined JSON blocks as text/plain", () => {
    const block = JSON.stringify({ entries: Array.from({ length: 2_000 }, (_, i) => `file-${i}`) });
    const result = budgetMcpToolResult(
      {
        content: [
          { type: "text", text: block },
          { type: "text", text: block },
        ],
      },
      { tokenBudget: roomyBudget(), blobStore: newStore() },
      "fs__dump",
    );
    expect(result.content[0]!.type).toBe("resource_link");
    expect((result.content[0] as { mimeType?: string }).mimeType).toBe("text/plain");
  });

  it("labels JSON-shaped text as application/json", () => {
    const json = JSON.stringify({ entries: Array.from({ length: 4_000 }, (_, i) => `file-${i}`) });
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: json }] },
      {
        tokenBudget: roomyBudget(),
        blobStore: newStore(),
      },
      "fs__dump",
    );
    expect((result.content[0] as { mimeType?: string }).mimeType).toBe("application/json");
  });

  it("never spills an oversized error: keeps head and tail around a marker", () => {
    const error = `${"H".repeat(20_000)}${"m".repeat(5_000)}${"T".repeat(20_000)}`;
    const tokenBudget = roomyBudget();
    const blobStore = newStore();
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: error }, IMAGE], isError: true },
      { tokenBudget, blobStore },
      "fs__dump",
    );
    expect(result.isError).toBe(true);
    expect(blobStore.bytesUsed()).toBe(0);
    expect(result.content.map((b) => b.type)).toEqual(["text", "image"]);
    const text = (result.content[0] as { text: string }).text;
    expectCut(text, error, "error output over the inline cap");
    expect(tokenBudget.turnTokens()).toBe(estimateTokens(text));
  });

  it("keeps a small error untouched", () => {
    const original = { content: [{ type: "text" as const, text: "boom" }], isError: true };
    const result = budgetMcpToolResult(
      original,
      { tokenBudget: roomyBudget(), blobStore: newStore() },
      "fs__dump",
    );
    expect(result.content).toEqual(original.content);
    expect(result.isError).toBe(true);
  });

  it("cuts the oversized text to the inline cap when the store refuses it, other blocks kept", () => {
    const big = `${"H".repeat(20_000)}${"y".repeat(5_000)}${"T".repeat(20_000)}`;
    const tokenBudget = roomyBudget();
    const result = budgetMcpToolResult(
      { content: [IMAGE, { type: "text", text: big }, { type: "text", text: "more" }] },
      { tokenBudget, blobStore: new BlobStore("run-test", { maxTotalBytes: 100 }) },
      "fs__dump",
    );
    expect(result.content.map((b) => b.type)).toEqual(["image", "text"]);
    const text = (result.content[1] as { text: string }).text;
    expectCut(text, `${big}\nmore`, "spill unavailable: blob store full");
    expect(tokenBudget.turnTokens()).toBe(estimateTokens(text));
  });

  it("never splits a surrogate pair where it cuts", () => {
    for (const lead of ["", "a"]) {
      const error = `${lead}${"😀".repeat(20_000)}`;
      const result = budgetMcpToolResult(
        { content: [{ type: "text", text: error }], isError: true },
        { tokenBudget: roomyBudget(), blobStore: newStore() },
        "fs__dump",
      );
      const text = (result.content[0] as { text: string }).text;
      expect(text.isWellFormed()).toBe(true);
      expectCut(text, error, "error output over the inline cap");
    }
  });

  it("once the turn's budget is spent, still delivers a short text and spills the others", () => {
    const tokenBudget = roomyBudget();
    tokenBudget.record(TURN_BUDGET_TOKENS);
    const deliver = (text: string) =>
      budgetMcpToolResult(
        { content: [{ type: "text", text }] },
        { tokenBudget, blobStore: newStore() },
        "fs__dump",
      ).content[0]!.type;
    expect(deliver("w".repeat(256 * 3.5))).toBe("text");
    expect(tokenBudget.turnTokens()).toBe(TURN_BUDGET_TOKENS + 256);
    expect(deliver("w".repeat(256 * 3.5 + 1))).toBe("resource_link");
  });

  it("delivers a text of the cap's size whole", () => {
    const original = { content: [{ type: "text" as const, text: "w".repeat(INLINE_CAP_CHARS) }] };
    const deps = { tokenBudget: roomyBudget(), blobStore: newStore() };
    expect(budgetMcpToolResult(original, deps, "fs__dump")).toBe(original);
  });
});

describe("boundUpstreamError", () => {
  it("cuts a huge JSON-RPC error message and drops its oversized data", () => {
    const err = new ProtocolError(-32001, `${"E".repeat(50_000)}END`, { blob: "d".repeat(50_000) });
    const bounded = boundUpstreamError(err) as ProtocolError;
    expect(bounded).toBeInstanceOf(ProtocolError);
    expect(bounded.code).toBe(-32001);
    expect(bounded.data).toBeUndefined();
    expect(bounded.message).toContain("characters removed (upstream error over the inline cap)");
    expect(bounded.message).toEndWith("END");
    expect(estimateTokens(bounded.message)).toBeLessThanOrEqual(INLINE_CAP_TOKENS);
  });

  it("leaves a small JSON-RPC error and its data unchanged", () => {
    const bounded = boundUpstreamError(new ProtocolError(-32001, "not found", { id: 7 }));
    expect(bounded).toMatchObject({ code: -32001, message: "not found", data: { id: 7 } });
  });

  it("returns a cancellation untouched", () => {
    const err = new DOMException("R".repeat(50_000), "AbortError");
    expect(boundUpstreamError(err)).toBe(err);
  });
});
