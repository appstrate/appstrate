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
    expect(traceOpening("?entry=3&action=call_1&traceFilter=errors")).toEqual({
      entryId: "3",
      callId: "call_1",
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
    { kind: "tool", id: "tool:c0", callId: "c0", entryId: "6", responseEntryId: null },
    { kind: "tool", id: "tool:c1", callId: "c1", entryId: "6", responseEntryId: "7" },
  ] as unknown as TranscriptItem[];
  const of = (entryId: string | null, callId: string | null) => lineOf(items, entryId, callId)?.id;

  it("is the action named among those of the entry, asked or answered by it", () => {
    expect(of("6", "c1")).toBe("tool:c1");
    expect(of("7", "c1")).toBe("tool:c1");
  });

  it("is the entry's first line without one, or for an action it does not hold", () => {
    expect(of("6", null)).toBe("6:0");
    expect(of("6", "gone")).toBe("6:0");
    expect(of("8", "c1")).toBeUndefined();
    expect(of(null, "c1")).toBeUndefined();
  });
});

describe("addressedLine", () => {
  const items = [
    { id: "7:0", entryId: "7" },
    { id: "tool:a", entryId: "42" },
  ] as TranscriptItem[];

  it("is the call an address names, else the first line of its entry", () => {
    const search = (link: string) => new URL(link, "http://localhost").search;
    expect(addressedLine(search(entryLink("/run", "42", "call_a|fc&b")))).toBe("tool:call_a|fc&b");
    expect(addressedLine(search(entryLink("/run", "7")))).toBe("7");
    expect(addressedLine("?traceFilter=errors")).toBeUndefined();
  });

  it("is found by its own id or by its entry's", () => {
    expect(lineAt(items, "tool:a")).toBe(items[1]);
    expect(lineAt(items, "7")).toBe(items[0]);
    expect(lineAt(items, "gone")).toBeUndefined();
  });
});

describe("entryLink", () => {
  const RUN = "/o/acme/s/spc_a/runs/run_1";

  it("names the entry on the run page's Trace", () => {
    expect(entryLink(RUN, "42")).toBe(`${RUN}?entry=42#trace`);
  });

  it("names which of the entry's actions, whatever its id holds", () => {
    const link = entryLink(RUN, "42", "call_a|fc&b");
    expect(link).toBe(`${RUN}?entry=42&action=call_a%7Cfc%26b#trace`);
  });
});
