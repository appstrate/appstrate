// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { lineAt, lineLink, traceOpening, transcriptExport } from "../run-trace";

describe("traceOpening", () => {
  it("reads a filter the Trace offers, nothing else", () => {
    expect(traceOpening("?traceFilter=errors").filter).toBe("errors");
    expect(traceOpening("?traceFilter=messages").filter).toBe("messages");
    expect(traceOpening("?traceFilter=loud").filter).toBeUndefined();
    expect(traceOpening("")).toEqual({ filter: undefined });
  });

  it("reads a line, which no filter hides", () => {
    expect(traceOpening("?entry=3%3A1&traceFilter=errors")).toEqual({ line: "3:1" });
    expect(traceOpening("?entry=3")).toEqual({ line: "3" });
  });
});

describe("transcriptExport", () => {
  it("is the entries as the API returns them, named after the run", () => {
    const entries: PublicTranscriptEntry[] = [
      {
        id: "1",
        turn_id: "trn_1",
        kind: "step",
        type: "log",
        level: "info",
        data: { message: "x" },
      },
    ];
    expect(transcriptExport("run_1", entries)).toEqual({
      filename: "run-run_1-transcript.json",
      content: { runId: "run_1", entries },
    });
  });
});

describe("lineAt", () => {
  const items = [
    { kind: "message", id: "7", entryId: "7" },
    { kind: "reasoning", id: "42:0", entryId: "42" },
    { kind: "message", id: "42:1", entryId: "42" },
    { kind: "tool", id: "42:3", callId: "call_1", entryId: "42", responseEntryId: null },
    { kind: "tool", id: "42:4", callId: "call_1", entryId: "42", responseEntryId: "43" },
  ] as TranscriptItem[];

  it("is the one an address made for it names", () => {
    for (const item of items) {
      const { search } = new URL(lineLink("/run", item.id), "http://localhost");
      expect(lineAt(items, traceOpening(search).line!)).toBe(item);
    }
  });

  it("is, for an entry alone, its first line or the call it answers", () => {
    expect(lineAt(items, "42")).toBe(items[1]);
    expect(lineAt(items, "43")).toBe(items[4]);
  });

  it("is none for an entry, or a place in one, that is not there", () => {
    expect(lineAt(items, "gone")).toBeUndefined();
    expect(lineAt(items, "42:9")).toBeUndefined();
  });
});

describe("lineLink", () => {
  it("names the line on the run page's Trace", () => {
    const RUN = "/o/acme/s/spc_a/runs/run_1";
    expect(lineLink(RUN, "42")).toBe(`${RUN}?entry=42#trace`);
    expect(lineLink(RUN, "42:3")).toBe(`${RUN}?entry=42%3A3#trace`);
  });
});
