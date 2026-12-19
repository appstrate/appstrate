// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { CHAT_MESSAGE_MAX_BYTES } from "@appstrate/core/chat-message";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { fitTranscriptEntry } from "../../../src/services/state/transcript-fit.ts";

const user = (...contents: string[]): TranscriptEntryBody => ({
  kind: "message",
  role: "user",
  parts: contents.map((content) => ({ type: "text" as const, content })),
});

const textsOf = (entry: TranscriptEntryBody): string[] => {
  if (entry.kind !== "message" || entry.role !== "user") throw new Error("shape");
  return entry.parts.map((part) => (part as { content: string }).content);
};

describe("fitTranscriptEntry", () => {
  it("stores a user message of 200 KiB whole", () => {
    const entry = user("m".repeat(200 * 1024));
    const fitted = fitTranscriptEntry(entry);
    expect(fitted.entry).toEqual(entry);
    expect(fitted.storedBytes).toBe(fitted.bytes);
  });

  it("stores a user message of the size a send accepts whole", () => {
    const entry = user("m".repeat(CHAT_MESSAGE_MAX_BYTES));
    expect(fitTranscriptEntry(entry).entry).toEqual(entry);
  });

  it("bounds again an entry over the entry limit, and stores it bounded when no budget fits", () => {
    const entry = user(...Array.from({ length: 4000 }, () => "p".repeat(2000)));
    const fitted = fitTranscriptEntry(entry);
    expect(fitted.storedBytes).toBeLessThan(fitted.bytes);
    expect(textsOf(fitted.entry)).toHaveLength(4000);
    expect(textsOf(fitted.entry)[0]).toContain("…(truncated, 2000 bytes)");
  });

  it("halves the budget of a user text until the entry fits", () => {
    const entry = user("m".repeat(CHAT_MESSAGE_MAX_BYTES), "n".repeat(CHAT_MESSAGE_MAX_BYTES));
    const fitted = fitTranscriptEntry(entry);
    expect(fitted.storedBytes).toBeLessThanOrEqual(TRANSCRIPT_ENTRY_BYTE_LIMIT);
    expect(fitted.partBudgetBytes).toBeLessThan(64 * 1024);
    expect(textsOf(fitted.entry)[0]).toContain("…(truncated,");
  });
});
