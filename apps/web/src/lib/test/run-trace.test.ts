// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { addressedCall, entryLink, lineOf, traceOpening, transcriptExport } from "../run-trace";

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
      action: "1",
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
  const of = (entryId: string | null, action: string | null) => lineOf(items, entryId, action)?.id;

  it("is the action at the place named in the entry, whatever id its provider gave it", () => {
    expect(of("6", "1")).toBe("6:1");
    expect(of("6", "2")).toBe("6:2");
  });

  it("is the action an entry answers", () => {
    expect(of("7", null)).toBe("6:2");
  });

  it("is the entry's first line without one, or for an action it does not hold", () => {
    expect(of("6", null)).toBe("6:0");
    expect(of("6", "gone")).toBe("6:0");
    expect(of("8", "1")).toBeUndefined();
    expect(of(null, "1")).toBeUndefined();
  });
});

describe("addressedCall", () => {
  it("is the line of the call an address names, none for another entry", () => {
    const link = entryLink("/run", { kind: "tool", id: "42:3", entryId: "42" });
    expect(addressedCall(new URL(link, "http://localhost").search)).toBe("42:3");
    expect(addressedCall("?entry=42")).toBeUndefined();
  });
});

describe("entryLink", () => {
  const RUN = "/o/acme/s/spc_a/runs/run_1";

  it("names the entry on the run page's Trace", () => {
    const line = { kind: "message", id: "42:0", entryId: "42" } as const;
    expect(entryLink(RUN, line)).toBe(`${RUN}?entry=42#trace`);
  });

  it("names which of the entry's actions by its place in it", () => {
    const link = entryLink(RUN, { kind: "tool", id: "42:3", entryId: "42" });
    expect(link).toBe(`${RUN}?entry=42&action=3#trace`);
  });
});
