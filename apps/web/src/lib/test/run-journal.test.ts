// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { entryLink, parseJournalFilter, transcriptExport } from "../run-journal";

describe("parseJournalFilter", () => {
  it("reads a filter the Journal offers, nothing else", () => {
    expect(parseJournalFilter("errors")).toBe("errors");
    expect(parseJournalFilter("messages")).toBe("messages");
    expect(parseJournalFilter("loud")).toBeUndefined();
    expect(parseJournalFilter(null)).toBeUndefined();
  });
});

describe("transcriptExport", () => {
  it("is the entries as the API returns them, named after the run", () => {
    const entries: PublicTranscriptEntry[] = [
      { id: "1", kind: "step", type: "log", level: "info", data: { message: "x" } },
    ];
    const { filename, json } = transcriptExport("run_1", entries);
    expect(filename).toBe("run-run_1-transcript.json");
    expect(JSON.parse(json)).toEqual({ run_id: "run_1", entries });
  });
});

describe("entryLink", () => {
  it("names the entry on the run page's Journal, dropping the overview's filter", () => {
    const link = entryLink(
      "https://app.test/o/acme/s/spc_a/runs/run_1?journalFilter=errors&entry=2#overview",
      "42",
    );
    expect(link).toBe("https://app.test/o/acme/s/spc_a/runs/run_1?entry=42#journal");
  });
});
