// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/turn-context.ts` — reading back how full a conversation's context is, off the
 * `context` its turns' `turn_end` steps carry.
 *
 * The absent cases matter as much as the levels: a conversation no turn
 * measured must read as "nothing to show", never as an empty gauge, because a
 * zero would claim a measurement that never happened.
 */

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  contextReading,
  latestConversationContext,
  thresholdShare,
} from "../src/ui/turn-context.ts";
import { assistantEntry, stepEntry, threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";

interface Measure {
  tokens: number;
  window: number;
  compact_at: number;
}

/** One closed turn; `summarized` puts a `compaction` step in its reply. */
function turn(n: number, context?: Measure, summarized = false): PublicTranscriptEntry[] {
  return [
    userEntry(`u${n}`, "hi"),
    ...(summarized ? [stepEntry(`c${n}`, "compaction", { tokens_before: 9 })] : []),
    assistantEntry(`a${n}`, "ok"),
    turnEndEntry(`e${n}`, {
      model_id: "mdl_opus",
      model_label: "Claude Opus 5",
      ...(context ? { context } : {}),
    }),
  ];
}

describe("latestConversationContext", () => {
  it("reads nothing from a conversation no turn measured", () => {
    expect(latestConversationContext([])).toBeNull();
    expect(latestConversationContext(threadOf(turn(1)))).toBeNull();
  });

  it("reads nothing from a malformed measure", () => {
    const thread = threadOf([
      userEntry("u1", "hi"),
      turnEndEntry("e1", { context: { tokens: "many", window: 200_000 } }),
    ]);
    expect(latestConversationContext(thread)).toBeNull();
  });

  it("reads the newest measure, past a closed turn that measured nothing", () => {
    const thread = threadOf([
      ...turn(1, { tokens: 10_000, window: 200_000, compact_at: 180_000 }),
      ...turn(2, { tokens: 45_000, window: 200_000, compact_at: 180_000 }),
      ...turn(3),
    ]);
    expect(latestConversationContext(thread)).toMatchObject({
      tokens: 45_000,
      ratio: 0.25,
      level: "ok",
      summarized: false,
      modelId: "mdl_opus",
      modelLabel: "Claude Opus 5",
    });
  });

  it("ignores a reply still running: the previous measure stands", () => {
    const thread = threadOf(
      [
        ...turn(1, { tokens: 10_000, window: 200_000, compact_at: 180_000 }),
        userEntry("u2", "again"),
        assistantEntry("a2", "…"),
      ],
      { running: true },
    );
    expect(latestConversationContext(thread)?.tokens).toBe(10_000);
  });

  it("says the history is summarized once any turn summarized it, even one that measured nothing", () => {
    const measure = { tokens: 10_000, window: 200_000, compact_at: 180_000 };
    const later = threadOf([...turn(1, measure), ...turn(2, undefined, true)]);
    expect(latestConversationContext(later)).toMatchObject({ tokens: 10_000, summarized: true });
    expect(latestConversationContext(threadOf(turn(1, measure, true)))?.summarized).toBe(true);
  });
});

describe("contextReading", () => {
  const at = (tokens: number) => contextReading({ tokens, window: 1_000_000, compactAt: 600_000 });

  it("fills and grades on the summarizing threshold, not the window", () => {
    expect(at(300_000)).toEqual({ ratio: 0.5, level: "ok" });
    expect(at(480_000).level).toBe("near");
    // The engine summarizes past the threshold, not at it.
    expect(at(600_000)).toEqual({ ratio: 1, level: "near" });
    expect(at(600_001).level).toBe("full");
  });

  it("grades a turn that summarized by its tokens alone: the summary is not made again", () => {
    const measure = (tokens: number) => ({ tokens, window: 1_000_000, compact_at: 600_000 });
    expect(latestConversationContext(threadOf(turn(1, measure(40_000), true)))).toMatchObject({
      level: "ok",
      summarized: true,
    });
    expect(latestConversationContext(threadOf(turn(1, measure(600_001), true)))?.level).toBe(
      "full",
    );
  });
});

describe("thresholdShare", () => {
  const share = (tokens: number) => thresholdShare({ tokens, compactAt: 100_000 });

  it("floors under the threshold, so just short of it never reads 100 %", () => {
    expect(share(99_600)).toBe(0.99);
    expect(share(100_000)).toBe(1);
  });

  it("is unclamped past the threshold, unlike the fill", () => {
    expect(share(150_000)).toBe(1.5);
    expect(contextReading({ tokens: 150_000, window: 200_000, compactAt: 100_000 }).ratio).toBe(1);
  });
});
