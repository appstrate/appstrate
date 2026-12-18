// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  entryLink,
  journalAnchor,
  parseJournalFilter,
  transcriptExport,
  transcriptIsWhole,
} from "../run-journal";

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
      {
        id: "1",
        turn_id: "trn_1",
        kind: "step",
        type: "log",
        level: "info",
        data: { message: "x" },
      },
    ];
    const { filename, json } = transcriptExport("run_1", entries);
    expect(filename).toBe("run-run_1-transcript.json");
    expect(JSON.parse(json)).toEqual({ runId: "run_1", entries });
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

describe("transcriptIsWhole", () => {
  it("hands the transcript out only once read whole, never while loading, failed or retrying", () => {
    expect(transcriptIsWhole("ready")).toBe(true);
    expect(transcriptIsWhole("loading")).toBe(false);
    expect(transcriptIsWhole("error")).toBe(false);
    expect(transcriptIsWhole("missing")).toBe(false);
  });
});

describe("journalAnchor", () => {
  it("scrolls to the entry a load, Back or Forward brought", () => {
    expect(journalAnchor({ entry: "7", navigation: "POP", openedFromList: null })).toBe("7");
    // Back to an entry the list had opened is a navigation too.
    expect(journalAnchor({ entry: "7", navigation: "POP", openedFromList: "7" })).toBe("7");
  });

  it("leaves the list where it is when the list itself opened the entry's detail", () => {
    expect(journalAnchor({ entry: "7", navigation: "PUSH", openedFromList: "7" })).toBeNull();
    expect(journalAnchor({ entry: "7", navigation: "REPLACE", openedFromList: "7" })).toBeNull();
  });

  it("scrolls to an entry named by any other means, and to none without one", () => {
    expect(journalAnchor({ entry: "9", navigation: "PUSH", openedFromList: "7" })).toBe("9");
    expect(journalAnchor({ entry: null, navigation: "POP", openedFromList: null })).toBeNull();
  });
});
