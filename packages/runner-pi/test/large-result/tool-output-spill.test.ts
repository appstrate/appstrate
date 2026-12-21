// SPDX-License-Identifier: Apache-2.0

/**
 * The inline-or-spill decision on a whole MCP result, and the bound on an error a server throws.
 */

import { describe, expect, it } from "bun:test";
import { ProtocolError } from "@appstrate/mcp-transport";
import { BlobStore } from "../../src/large-result/blob-store.ts";
import { TokenBudget } from "../../src/large-result/token-budget.ts";
import { budgetMcpToolResult } from "../../src/large-result/tool-output-spill.ts";
import { boundUpstreamError } from "../../src/large-result/upstream-error.ts";

describe("budgetMcpToolResult", () => {
  // Cap 100 tokens ≈ 350 chars under the default chars/3.5 estimator.
  const newBudget = () => new TokenBudget({ inlineCapTokens: 100, runBudgetTokens: 10_000 });
  const newStore = () => new BlobStore("run-test", { maxTotalBytes: 1024 * 1024 });
  const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  const RESOURCE = {
    type: "resource" as const,
    resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "embedded" },
  };
  const LINK = { type: "resource_link" as const, uri: "file:///b.txt", name: "b.txt" };

  /** `text` is `original`'s head and tail around the cut marker, sized to the inline cap. */
  function expectCut(text: string, original: string, reason: string, tokenBudget: TokenBudget) {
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
    expect(tokenBudget.estimate(text)).toBeLessThanOrEqual(tokenBudget.inlineCapTokens);
  }

  it("spills an oversized text result to the blob store as one resource_link", () => {
    const big = "line of a very large directory tree\n".repeat(200);
    const tokenBudget = newBudget();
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
    expect(tokenBudget.consumedTokens()).toBe(0);
  });

  it("returns a small result untouched and records its tokens", () => {
    const tokenBudget = newBudget();
    const blobStore = newStore();
    const original = {
      content: [{ type: "text" as const, text: "small" }, IMAGE],
      structuredContent: { ok: true },
    };
    const result = budgetMcpToolResult(original, { tokenBudget, blobStore }, "fs__dump");
    expect(result.content).toEqual(original.content);
    expect(result.structuredContent).toEqual({ ok: true });
    expect(tokenBudget.consumedTokens()).toBe(tokenBudget.estimate("small"));
    expect(blobStore.size()).toBe(0);
  });

  it("budgets all text blocks together: many small blocks over the cap spill as one", () => {
    const blocks = Array.from({ length: 500 }, (_, i) => ({
      type: "text" as const,
      text: `entry-${i}`,
    }));
    const blobStore = newStore();
    const result = budgetMcpToolResult(
      { content: blocks },
      { tokenBudget: newBudget(), blobStore },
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
    const half = "x".repeat(300);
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
      { tokenBudget: newBudget(), blobStore },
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
    const block = JSON.stringify({ entries: Array.from({ length: 50 }, (_, i) => `file-${i}`) });
    const result = budgetMcpToolResult(
      {
        content: [
          { type: "text", text: block },
          { type: "text", text: block },
        ],
      },
      { tokenBudget: newBudget(), blobStore: newStore() },
      "fs__dump",
    );
    expect(result.content[0]!.type).toBe("resource_link");
    expect((result.content[0] as { mimeType?: string }).mimeType).toBe("text/plain");
  });

  it("labels JSON-shaped text as application/json", () => {
    const json = JSON.stringify({ entries: Array.from({ length: 100 }, (_, i) => `file-${i}`) });
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: json }] },
      {
        tokenBudget: newBudget(),
        blobStore: newStore(),
      },
      "fs__dump",
    );
    expect((result.content[0] as { mimeType?: string }).mimeType).toBe("application/json");
  });

  it("never spills an oversized error: keeps head and tail around a marker", () => {
    const head = "H".repeat(1000);
    const tail = "T".repeat(1000);
    const error = `${head}${"m".repeat(5000)}${tail}`;
    const tokenBudget = newBudget();
    const blobStore = newStore();
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: error }, IMAGE], isError: true },
      { tokenBudget, blobStore },
      "fs__dump",
    );
    expect(result.isError).toBe(true);
    expect(blobStore.size()).toBe(0);
    expect(result.content.map((b) => b.type)).toEqual(["text", "image"]);
    const text = (result.content[0] as { text: string }).text;
    expectCut(text, error, "error output over the inline cap", tokenBudget);
  });

  it("delivers the marker alone when the cap cannot hold it", () => {
    const tokenBudget = new TokenBudget({ inlineCapTokens: 5, runBudgetTokens: 100 });
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: "H".repeat(1000) }], isError: true },
      { tokenBudget, blobStore: newStore() },
      "fs__dump",
    );
    expect((result.content[0] as { text: string }).text).toBe(
      "[… output cut: 1000 characters removed (error output over the inline cap) …]",
    );
  });

  it("keeps a small error untouched", () => {
    const original = { content: [{ type: "text" as const, text: "boom" }], isError: true };
    const result = budgetMcpToolResult(
      original,
      { tokenBudget: newBudget(), blobStore: newStore() },
      "fs__dump",
    );
    expect(result.content).toEqual(original.content);
    expect(result.isError).toBe(true);
  });

  it("when the store refuses mixed text and image blocks cuts the oversized text to the inline cap", () => {
    const big = `${"H".repeat(1000)}${"y".repeat(2000)}${"T".repeat(1000)}`;
    const tokenBudget = newBudget();
    const result = budgetMcpToolResult(
      { content: [IMAGE, { type: "text", text: big }, { type: "text", text: "more" }] },
      { tokenBudget, blobStore: new BlobStore("run-test", { maxTotalBytes: 100 }) },
      "fs__dump",
    );
    expect(result.content.map((b) => b.type)).toEqual(["image", "text"]);
    const text = (result.content[1] as { text: string }).text;
    expectCut(text, `${big}\nmore`, "spill unavailable: blob store full", tokenBudget);
    expect(tokenBudget.consumedTokens()).toBe(tokenBudget.estimate(text));
  });

  it("with the blob store full cuts the oversized text to the inline cap", () => {
    const big = `${"H".repeat(1000)}${"y".repeat(2000)}${"T".repeat(1000)}`;
    const tokenBudget = newBudget();
    const blobStore = new BlobStore("run-test", { maxTotalBytes: 100 });
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: big }] },
      {
        tokenBudget,
        blobStore,
      },
      "fs__dump",
    );
    const text = (result.content[0] as { text: string }).text;
    expectCut(text, big, "spill unavailable: blob store full", tokenBudget);
    expect(tokenBudget.consumedTokens()).toBe(tokenBudget.estimate(text));
  });

  it("delivers a cap-sized text whole once the run budget is spent", () => {
    const tokenBudget = new TokenBudget({ inlineCapTokens: 100, runBudgetTokens: 100 });
    tokenBudget.record(90);
    const fits = "w".repeat(300); // 86 tokens: under the cap, over what the run has left
    const result = budgetMcpToolResult(
      { content: [{ type: "text", text: fits }] },
      { tokenBudget, blobStore: new BlobStore("run-test", { maxTotalBytes: 100 }) },
      "fs__dump",
    );
    expect(result.content).toEqual([{ type: "text", text: fits }]);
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
    const budget = new TokenBudget();
    expect(budget.estimate(bounded.message)).toBeLessThanOrEqual(budget.inlineCapTokens);
  });

  it("leaves a small JSON-RPC error and its data unchanged", () => {
    const bounded = boundUpstreamError(new ProtocolError(-32001, "not found", { id: 7 }));
    expect(bounded).toMatchObject({ code: -32001, message: "not found", data: { id: 7 } });
  });

  it("returns a cancellation untouched", () => {
    const err = new Error("R".repeat(50_000));
    expect(boundUpstreamError(err, AbortSignal.abort())).toBe(err);
  });
});
