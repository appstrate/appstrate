// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { createEntryAppender } from "../../../../src/services/chat-messages/entry-appender.ts";

const step = (type: "compaction" | "reprompt"): TranscriptEntryBody => ({
  kind: "step",
  type,
  level: "info",
  data: {},
});

describe("createEntryAppender", () => {
  it("stores entries in the order they are handed over, whatever a body waits for", async () => {
    const stored: string[] = [];
    const append = createEntryAppender(async (entry) => {
      stored.push(entry.kind === "step" ? entry.type : entry.kind);
      return { entryId: String(stored.length) };
    });
    let anchorKnown!: () => void;
    const anchor = new Promise<void>((resolve) => (anchorKnown = resolve));

    // A compaction waits for the position of the entry its summary keeps history from; a step
    // handed meanwhile must not take an earlier position.
    const compaction = append(anchor.then(() => step("compaction")));
    const reprompt = append(step("reprompt"));
    anchorKnown();

    expect(await compaction).toEqual({ entryId: "1" });
    expect(await reprompt).toEqual({ entryId: "2" });
    expect(stored).toEqual(["compaction", "reprompt"]);
  });

  it("goes on after a store failure, and settles", async () => {
    let calls = 0;
    const append = createEntryAppender(async () => {
      calls += 1;
      if (calls === 1) throw new Error("store unavailable");
      return { entryId: String(calls) };
    });
    const failed = append(step("reprompt"));
    const next = append(step("reprompt"));
    await expect(failed).rejects.toThrow("store unavailable");
    expect(await next).toEqual({ entryId: "2" });
    await append.settled();
  });
});
