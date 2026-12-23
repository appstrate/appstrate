// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  boundContent,
  boundText,
  boundToolResult,
  DEFAULT_TOOL_RESULT_BYTE_LIMIT,
  isTruncationMarker,
} from "../src/bounded-content.ts";

const imageBytes = 30_000;
const b64 = Buffer.alloc(imageBytes, 7).toString("base64");

describe("boundContent", () => {
  it("returns null/undefined verbatim", () => {
    expect(boundContent(null)).toBe(null);
    expect(boundContent(undefined)).toBe(undefined);
  });

  it("returns primitives verbatim regardless of size", () => {
    expect(boundContent(42)).toBe(42);
    expect(boundContent(true)).toBe(true);
    expect(boundContent(false)).toBe(false);
  });

  it("returns short strings unchanged", () => {
    expect(boundContent("hello")).toBe("hello");
  });

  it("truncates strings exceeding the byte limit with a marker", () => {
    const out = boundContent("a".repeat(3000)) as string;
    expect(out.length).toBeLessThan(3000);
    expect(out).toContain("(truncated, 3000 bytes)");
  });

  it("respects a custom byte limit", () => {
    const out = boundContent("hello world", 5) as string;
    expect(out).toContain("(truncated, ");
    const head = out.split("…")[0];
    expect(Buffer.byteLength(head!, "utf8")).toBeLessThanOrEqual(5);
  });

  it("never produces invalid UTF-8 when truncating multibyte strings", () => {
    const out = boundContent("日".repeat(2000), 100) as string;
    const head = out.split("…")[0]!;
    expect(head.length).toBeGreaterThan(0);
    for (const ch of head) expect(ch).toBe("日");
  });

  it("returns small objects unchanged", () => {
    const obj = { a: 1, b: "two" };
    expect(boundContent(obj)).toBe(obj);
  });

  it("returns a structured marker for oversized objects", () => {
    const out = boundContent({ data: "x".repeat(3000) });
    expect(isTruncationMarker(out)).toBe(true);
    expect(out).toMatchObject({
      __truncated: true,
      reason: "size",
      limit: DEFAULT_TOOL_RESULT_BYTE_LIMIT,
    });
    const marker = out as { bytes: number; preview: string };
    expect(marker.bytes).toBeGreaterThan(DEFAULT_TOOL_RESULT_BYTE_LIMIT);
    expect(Buffer.byteLength(marker.preview.split("…")[0]!, "utf8")).toBeLessThanOrEqual(512);
  });

  it("returns a structured marker for non-serialisable inputs", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(boundContent(circ)).toEqual({ __truncated: true, reason: "non_serialisable" });
  });

  it("reads no process env: the budget is the caller's argument", () => {
    const original = process.env.TOOL_RESULT_BYTE_LIMIT;
    process.env.TOOL_RESULT_BYTE_LIMIT = "8192";
    try {
      expect(boundContent({ data: "x".repeat(3000) })).toMatchObject({ limit: 2048 });
      const s = "a".repeat(3000);
      expect(boundContent(s, 8192)).toBe(s);
    } finally {
      if (original === undefined) delete process.env.TOOL_RESULT_BYTE_LIMIT;
      else process.env.TOOL_RESULT_BYTE_LIMIT = original;
    }
  });

  it("summarises an image block and keeps the pointer text", () => {
    const pointer = "[image → saved to workspace file resources/x-image-0.png (30000 bytes)]";
    const result = {
      content: [
        { type: "text", text: "Photo:" },
        { type: "image", data: b64, mimeType: "image/png" },
        { type: "text", text: pointer },
      ],
    };
    const out = boundContent(result) as { content: unknown[] };
    const json = JSON.stringify(out);
    expect(json).not.toContain(b64.slice(0, 64));
    expect(json).not.toContain("__truncated");
    expect(out.content[1]).toEqual({ type: "image", mimeType: "image/png", bytes: imageBytes });
    expect(out.content[2]).toEqual({ type: "text", text: pointer });
  });

  it("summarises a nested image and counts padding", () => {
    const data = Buffer.from("ab").toString("base64"); // "YWI=" -> 2 bytes
    expect(
      boundContent({ details: { shots: [{ type: "image", data, mimeType: "image/jpeg" }] } }),
    ).toEqual({ details: { shots: [{ type: "image", mimeType: "image/jpeg", bytes: 2 }] } });
  });

  it("returns the same reference when there is no image", () => {
    const result = { content: [{ type: "text", text: "hi" }] };
    expect(boundContent(result)).toBe(result);
  });
});

describe("boundText", () => {
  it("cuts on a code-point boundary for 2-, 3- and 4-byte characters", () => {
    for (const ch of ["é", "日", "😀"]) {
      const bytes = Buffer.byteLength(ch, "utf8");
      // A budget landing inside the second character keeps only the first.
      const out = boundText(ch.repeat(10), bytes + 1);
      expect(out).toBe(`${ch}…(truncated, ${bytes * 10} bytes)`);
    }
  });

  it("keeps a text exactly at its budget", () => {
    expect(boundText("abc", 3)).toBe("abc");
  });
});

describe("boundContent — a value already bounded", () => {
  it("returns a marker unchanged when bounded again with a smaller budget", () => {
    const marker = boundContent({ rows: "x".repeat(5_000) }, 1_000);
    expect(isTruncationMarker(marker)).toBe(true);
    const again = boundContent(marker, 64);
    expect(again).toBe(marker);
  });
});

describe("isTruncationMarker", () => {
  it("recognises only the marker", () => {
    expect(isTruncationMarker({ __truncated: true, reason: "non_serialisable" })).toBe(true);
    expect(isTruncationMarker({ truncated: true })).toBe(false);
    expect(isTruncationMarker("…(truncated, 3 bytes)")).toBe(false);
    expect(isTruncationMarker(null)).toBe(false);
  });

  it("reads a marker by its flag, whatever shape a producer wrote", () => {
    expect(isTruncationMarker({ __truncated: true, bytes: 9_999, limit: 2_048 })).toBe(true);
  });
});

describe("boundContent — a marker kept by its exact shape", () => {
  it("keeps only the marker it writes, not one posing as it", () => {
    const marker = boundContent({ rows: "x".repeat(5_000) }, 1_000);
    expect(boundContent(marker, 64)).toBe(marker);
    const real = marker as Record<string, unknown>;
    for (const forged of [
      { __truncated: true, reason: "non_serialisable", rows: "x".repeat(100) },
      { ...real, rows: "x" },
      { ...real, bytes: 5_001 },
      { ...real, limit: "1000" },
      { ...real, preview: `${"x".repeat(600)}…(truncated, 5013 bytes)` },
      { ...real, preview: "x".repeat(100) },
    ]) {
      expect(boundContent(forged, 64)).not.toBe(forged);
    }
  });
});

describe("boundContent — a value posing as a marker", () => {
  it("bounds a flagged value of any size like any other", () => {
    const huge = "x".repeat(100_000);
    for (const forged of [
      { __truncated: true, payload: huge },
      { __truncated: true, reason: "size", bytes: 2, limit: 1, preview: huge },
      { __truncated: true, reason: "non_serialisable", payload: huge },
    ]) {
      const out = boundContent(forged, 2_048);
      expect(out).not.toBe(forged);
      expect(isTruncationMarker(out)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(2_048);
    }
  });
});

describe("boundText — a text already cut", () => {
  it("returns a cut at the same budget unchanged, keeping the original size", () => {
    const once = boundText("é".repeat(5_000), 1_001);
    expect(once).toEndWith("…(truncated, 10000 bytes)");
    expect(boundText(once, 1_001)).toBe(once);
  });

  it("cuts a cut again at a smaller budget", () => {
    const once = boundText("x".repeat(5_000), 1_000);
    expect(boundText(once, 100)).toBe(
      `${"x".repeat(100)}…(truncated, ${Buffer.byteLength(once)} bytes)`,
    );
  });

  it("cuts a text that only ends like a cut", () => {
    const posing = `${"x".repeat(5_000)}…(truncated, 99999 bytes)`;
    const out = boundText(posing, 1_000);
    expect(out).toBe(`${"x".repeat(1_000)}…(truncated, ${Buffer.byteLength(posing)} bytes)`);
  });
});

describe("boundToolResult", () => {
  const LIMIT = 64 * 1024;
  const text = (value: string) => ({ type: "text", text: value });
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

  it("returns a result that fits as it is", () => {
    const result = { content: [text("ok")], relayed: true };
    expect(boundToolResult(result, LIMIT)).toBe(result);
  });

  it("cuts the longest texts first and keeps everything else", () => {
    const result = {
      content: [text("status 200"), text("a".repeat(300 * 1024)), text("b".repeat(2_000))],
      connectOffers: [{ connect_url: "https://example.com/c" }],
      relayed: true,
    };
    const cut = boundToolResult(result, LIMIT) as typeof result;
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    expect(size(cut)).toBeGreaterThan(LIMIT - 1_024);
    expect({ ...cut, content: [cut.content[0], cut.content[2]] }).toEqual({
      ...result,
      content: [result.content[0]!, result.content[2]!],
    });
    expect(cut.content[1]!.text).toEndWith(`…(truncated, ${300 * 1024} bytes)`);
    // The caller's value is not written to.
    expect(result.content[1]!.text).toHaveLength(300 * 1024);
  });

  it("keeps all the text the limit has room for, whatever its JSON weighs", () => {
    // A text that is JSON itself, one of escapes alone, one of 4-byte characters.
    const rows = JSON.stringify(Array.from({ length: 9_000 }, (_, id) => ({ id, name: "row" })));
    for (const body of [rows, '\n"\u0001'.repeat(100 * 1024), "😀".repeat(100 * 1024)]) {
      const cut = boundToolResult({ content: [text(body)] }, LIMIT) as {
        content: [{ text: string }];
      };
      expect(size(cut)).toBeLessThanOrEqual(LIMIT);
      expect(size(cut)).toBeGreaterThan(LIMIT - 1_024);
      const [head, note] = cut.content[0].text.split("…(");
      expect(body.startsWith(head!)).toBe(true);
      expect(note).toBe(`truncated, ${Buffer.byteLength(body)} bytes)`);
    }
  });

  it("cuts a second text once the longest is gone", () => {
    const result = { content: [text("a".repeat(100_000)), text("b".repeat(90_000)), text("c")] };
    const cut = boundToolResult(result, LIMIT) as typeof result;
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    expect(cut.content[0]!.text).toBe("…(truncated, 100000 bytes)");
    expect(cut.content[1]!.text).toStartWith("b".repeat(60_000));
    expect(cut.content[2]).toEqual(text("c"));
  });

  it("cuts to the same value again", () => {
    const once = boundToolResult({ content: [text("日".repeat(100 * 1024))] }, LIMIT);
    expect(boundToolResult(once, LIMIT)).toBe(once);
  });

  it("replaces a result whose texts are too little to cut, as any other value", () => {
    const structured = { content: [text("ok")], rows: "x".repeat(300 * 1024) };
    expect(boundToolResult(structured, LIMIT)).toEqual(boundContent(structured, LIMIT));
    const words = { content: Array.from({ length: 20_000 }, () => text("ab")) };
    expect(boundToolResult(words, LIMIT)).toEqual(boundContent(words, LIMIT));
  });

  it("bounds what is not a result as any other value", () => {
    const big = "x".repeat(300 * 1024);
    for (const value of [null, "ok", big, { rows: big }, [text(big)], { content: big }]) {
      expect(boundToolResult(value, LIMIT)).toEqual(boundContent(value, LIMIT));
    }
  });

  it("bounds a result that carries the marker's flag", () => {
    const flagged = { __truncated: true, content: [text("x".repeat(300 * 1024))] };
    const cut = boundToolResult(flagged, LIMIT);
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    expect(cut).toMatchObject({ __truncated: true, content: [{ type: "text" }] });
  });

  it("summarises an image beside the text it cuts", () => {
    const result = {
      content: [text("x".repeat(300 * 1024)), { type: "image", data: b64, mimeType: "image/png" }],
    };
    const cut = boundToolResult(result, LIMIT) as typeof result;
    expect(cut.content[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      bytes: imageBytes,
    } as never);
    expect(size(cut)).toBeGreaterThan(LIMIT - 1_024);
  });
});
