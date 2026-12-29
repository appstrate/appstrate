// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import {
  addressedLine,
  entryLink,
  lineAt,
  lineOf,
  traceOpening,
  transcriptExport,
} from "../run-trace";

describe("traceOpening", () => {
  it("reads a filter the Trace offers, nothing else", () => {
    expect(traceOpening("?traceFilter=errors").filter).toBe("errors");
    expect(traceOpening("?traceFilter=messages").filter).toBe("messages");
    expect(traceOpening("?traceFilter=loud").filter).toBeUndefined();
    expect(traceOpening("").filter).toBeUndefined();
  });

  it("reads a line, which no filter hides", () => {
    expect(traceOpening("?entry=3&action=1&traceFilter=errors")).toEqual({
      entryId: "3",
      place: "1",
    });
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

describe("lineOf", () => {
  const items = [
    { kind: "message", id: "6:0", entryId: "6" },
    { kind: "tool", id: "6:1", callId: "call_1", entryId: "6", responseEntryId: null },
    { kind: "tool", id: "6:2", callId: "call_1", entryId: "6", responseEntryId: "7" },
  ] as unknown as TranscriptItem[];
  const of = (entryId: string | null, place: string | null) => lineOf(items, entryId, place)?.id;

  it("is the line at the place named in the entry, whatever id its provider gave a call", () => {
    expect(of("6", "1")).toBe("6:1");
    expect(of("6", "2")).toBe("6:2");
  });

  it("is the action an entry answers", () => {
    expect(of("7", null)).toBe("6:2");
  });

  it("is the entry's first line without one, or for a place it does not hold", () => {
    expect(of("6", null)).toBe("6:0");
    expect(of("6", "gone")).toBe("6:0");
    expect(of("8", "1")).toBeUndefined();
    expect(of(null, "1")).toBeUndefined();
  });
});

describe("addressedLine", () => {
  const items = [
    { kind: "message", id: "7", entryId: "7" },
    { kind: "reasoning", id: "42:0", entryId: "42" },
    { kind: "message", id: "42:1", entryId: "42" },
    { kind: "tool", id: "42:3", entryId: "42", responseEntryId: "43" },
  ] as TranscriptItem[];
  const addressed = (item: TranscriptItem | undefined) => {
    const link = entryLink("/run", { ...item!, entryId: item!.entryId! });
    return addressedLine(new URL(link, "http://localhost").search);
  };

  it("is the line at the place an address names, else the first one of its entry", () => {
    for (const item of items) expect(addressed(item)).toBe(item.id);
    expect(addressedLine("?entry=42")).toBe("42");
    expect(addressedLine("?traceFilter=errors")).toBeUndefined();
    expect(addressedLine("?action=3")).toBeUndefined();
  });

  it("is found by its own id, by its entry's or by that of its response", () => {
    expect(lineAt(items, "42:3")).toBe(items[3]);
    expect(lineAt(items, "42")).toBe(items[1]);
    expect(lineAt(items, "43")).toBe(items[3]);
  });

  it("is none for an entry or a place that is not there", () => {
    expect(lineAt(items, "gone")).toBeUndefined();
    expect(lineAt(items, addressedLine("?entry=42&action=9")!)).toBeUndefined();
  });
});

describe("entryLink", () => {
  const RUN = "/o/acme/s/spc_a/runs/run_1";

  it("names the entry on the run page's Trace", () => {
    expect(entryLink(RUN, { id: "42", entryId: "42" })).toBe(`${RUN}?entry=42#trace`);
  });

  it("names which of the entry's lines, of any kind, by its place in it", () => {
    const link = entryLink(RUN, { id: "42:3", entryId: "42" });
    expect(link).toBe(`${RUN}?entry=42&action=3#trace`);
  });
});
