// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  ChunkRequestError,
  DEFAULT_CHUNK_CHARS,
  MAX_CHUNK_CHARS,
  MAX_PATTERN_CHARS,
  MAX_PATTERN_MATCHES,
  MAX_SOURCE_BYTES,
  chunkSummary,
  isChunkRequested,
  parseChunkRequest,
  readChunk,
} from "../../src/large-result/reader.ts";

/** Every chunk of `text`, following `nextOffset` from 0. */
function readAll(text: string, limit: number) {
  const chunks = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const chunk = readChunk({ text }, { offset, limit });
    chunks.push(chunk);
    offset = chunk.nextOffset;
  }
  return chunks;
}

describe("readChunk by range", () => {
  it("returns the default chunk, the offset to continue from and the total size", () => {
    const text = "x".repeat(DEFAULT_CHUNK_CHARS * 2 + 5);
    const first = readChunk({ text, mimeType: "application/json" });
    expect(first.text).toHaveLength(DEFAULT_CHUNK_CHARS);
    expect(first).toMatchObject({
      offset: 0,
      nextOffset: DEFAULT_CHUNK_CHARS,
      totalSize: text.length,
      mimeType: "application/json",
    });
    const last = readChunk({ text }, { offset: DEFAULT_CHUNK_CHARS * 2 });
    expect(last.text).toBe("xxxxx");
    expect(last.nextOffset).toBeNull();
  });

  it("covers the whole text, each character once, when the reads follow nextOffset", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i} ${"·".repeat(i % 37)}`).join(
      "\n",
    );
    const chunks = readAll(text, 997);
    expect(chunks.map((c) => c.text).join("")).toBe(text);
    for (const [i, chunk] of chunks.entries()) {
      if (i > 0) expect(chunk.offset).toBe(chunks[i - 1]!.nextOffset!);
      expect(chunk.text.length).toBeLessThanOrEqual(997);
    }
  });

  it("ends a range after a newline past its midpoint, so lines come back whole", () => {
    const text = "aaaa\nbbbb\ncccc\ndddd";
    const chunk = readChunk({ text }, { limit: 12 });
    expect(chunk.text).toBe("aaaa\nbbbb\n");
    expect(chunk.nextOffset).toBe(10);
  });

  it("cuts a single-line text at the limit", () => {
    const text = `{"items":[${"1,".repeat(1000)}1]}`;
    const chunk = readChunk({ text }, { limit: 100 });
    expect(chunk.text).toBe(text.slice(0, 100));
    expect(chunk.nextOffset).toBe(100);
  });

  it("never splits a surrogate pair", () => {
    const text = "ab😀cd";
    const head = readChunk({ text }, { limit: 3 });
    expect(head.text).toBe("ab");
    expect(head.nextOffset).toBe(2);
    expect(readChunk({ text }, { offset: 3 }).text).toBe("cd");
    expect(
      readAll(text, 3)
        .map((c) => c.text)
        .join(""),
    ).toBe(text);
  });

  it("returns an empty, final chunk at the end and refuses an offset past it", () => {
    expect(readChunk({ text: "abc" }, { offset: 3 })).toMatchObject({
      text: "",
      nextOffset: null,
      totalSize: 3,
    });
    expect(() => readChunk({ text: "abc" }, { offset: 4 })).toThrow(ChunkRequestError);
  });
});

describe("readChunk by pattern", () => {
  it("lists each line containing the literal text with its line number and offset", () => {
    const text = "alpha\nbeta error one\ngamma\nERROR upper\nerror again\n";
    const chunk = readChunk({ text }, { pattern: "error" });
    expect(chunk.text).toBe(`2:11: beta error one\n5:39: error again`);
    expect(chunk).toMatchObject({ matchCount: 2, nextOffset: null, pattern: "error", offset: 0 });
    // The offset of an entry is where a range read finds it.
    expect(readChunk({ text }, { offset: 39, limit: 5 }).text).toBe("error");
  });

  it("lists a line once whatever the number of matches on it", () => {
    const chunk = readChunk({ text: "a a a\nb\na" }, { pattern: "a" });
    expect(chunk.text).toBe("1:0: a a a\n3:8: a");
  });

  it("shows the context around each match of a long line, cut at both ends", () => {
    const text = `${"x".repeat(1000)}NEEDLE${"y".repeat(1000)}NEEDLE${"z".repeat(1000)}`;
    const chunk = readChunk({ text }, { pattern: "NEEDLE" });
    const entries = chunk.text.split("\n");
    expect(entries).toEqual([
      `1:1000: …${"x".repeat(200)}NEEDLE${"y".repeat(200)}…`,
      `1:2006: …${"y".repeat(200)}NEEDLE${"z".repeat(200)}…`,
    ]);
  });

  it("stops at the limit or the match cap with the offset of the next match", () => {
    const text = Array.from({ length: 300 }, (_, i) => `row ${i} hit`).join("\n");
    // Three 15-character entries and their separators fill 47 characters.
    const byLimit = readChunk({ text }, { pattern: "hit", limit: 47 });
    expect(byLimit.matchCount).toBe(3);
    expect(byLimit.nextOffset).toBe(text.indexOf("row 3 hit") + "row 3 ".length);

    const byCap = readChunk({ text }, { pattern: "hit", limit: MAX_CHUNK_CHARS });
    expect(byCap.matchCount).toBe(MAX_PATTERN_MATCHES);
    const next = readChunk({ text }, { pattern: "hit", offset: byCap.nextOffset!, limit: 30 });
    expect(next.text.startsWith(`${MAX_PATTERN_MATCHES + 1}:`)).toBe(true);
  });

  it("finds every match once across continued reads", () => {
    const text = Array.from({ length: 1000 }, (_, i) => (i % 3 === 0 ? `k${i}` : `n${i}`)).join(
      "\n",
    );
    const lines: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const chunk = readChunk({ text }, { pattern: "k", offset, limit: 200 });
      lines.push(...chunk.text.split("\n").filter(Boolean));
      offset = chunk.nextOffset;
    }
    expect(lines).toHaveLength(334);
    expect(new Set(lines).size).toBe(334);
  });

  it("matches the pattern literally: regular-expression syntax is text", () => {
    const text = "price (USD) is $5.00\nprice 5x00";
    expect(readChunk({ text }, { pattern: "$5.00" }).text).toBe("1:15: price (USD) is $5.00");
    expect(readChunk({ text }, { pattern: "(USD)" }).matchCount).toBe(1);
    expect(readChunk({ text }, { pattern: "5.00" }).matchCount).toBe(1);
  });

  it("returns within its bound on catastrophic-backtracking input at the size cap", () => {
    const size = MAX_SOURCE_BYTES;
    const text = `${"a".repeat(size - 1)}!`;
    // `(a+)+$` stalls a backtracking engine on this input; read literally it simply does not match.
    let started = performance.now();
    const regex = readChunk({ text }, { pattern: "(a+)+$" });
    expect(regex.matchCount).toBe(0);
    // The worst case of a naive substring search (pattern × text comparisons, ~16 billion here):
    // the longest pattern, failing at its last character at every position.
    const worst = `${"a".repeat(MAX_PATTERN_CHARS - 1)}b`;
    const naiveWorst = readChunk({ text }, { pattern: worst });
    expect(naiveWorst.matchCount).toBe(0);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5_000);

    // Matches near the end of a long line cost their context, not the line.
    started = performance.now();
    const many = readChunk({ text }, { pattern: "aaaa", limit: MAX_CHUNK_CHARS });
    expect(many.matchCount).toBe(MAX_PATTERN_MATCHES);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("parseChunkRequest", () => {
  it("reads the three arguments and says whether any was given", () => {
    expect(parseChunkRequest({ uri: "x" })).toEqual({});
    expect(isChunkRequested(parseChunkRequest({}))).toBe(false);
    const request = parseChunkRequest({ offset: 10, limit: 20, pattern: "p" });
    expect(request).toEqual({ offset: 10, limit: 20, pattern: "p" });
    expect(isChunkRequested(request)).toBe(true);
  });

  it("refuses values out of their range", () => {
    for (const args of [
      { offset: -1 },
      { offset: 1.5 },
      { offset: "3" },
      { limit: 0 },
      { limit: MAX_CHUNK_CHARS + 1 },
      { pattern: "" },
      { pattern: 3 },
      { pattern: "p".repeat(MAX_PATTERN_CHARS + 1) },
    ]) {
      expect(() => parseChunkRequest(args)).toThrow(ChunkRequestError);
    }
  });
});

describe("chunkSummary", () => {
  it("is the snake_case position every read tool returns", () => {
    expect(chunkSummary("appfile://f", readChunk({ text: "abcdef" }, { limit: 2 }))).toEqual({
      uri: "appfile://f",
      unit: "characters",
      offset: 0,
      next_offset: 2,
      total_size: 6,
    });
    expect(chunkSummary("u", readChunk({ text: "ab\nb" }, { pattern: "b" }))).toMatchObject({
      pattern: "b",
      match_count: 2,
      next_offset: null,
    });
  });
});
