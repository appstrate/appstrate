// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/conversation-stats.ts` — a conversation's record from its turns' steps. A message no
 * turn closed (a user message, a reply still running) names no model.
 */

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { conversationStats } from "../src/ui/conversation-stats.ts";
import { assistantEntry, stepEntry, threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";

/** One user message and the reply that answers it, closed by a `turn_end` carrying `end`. */
function turn(n: number, end: Record<string, unknown>): PublicTranscriptEntry[] {
  return [userEntry(`u${n}`, "hi"), assistantEntry(`a${n}`, "ok"), turnEndEntry(`e${n}`, end)];
}

const FLASH = { model_id: "mdl_flash", model_label: "DeepSeek V4.1 Flash" };
const OPUS = { model_id: "mdl_opus", model_label: "Claude Opus 5" };
const FAILED = { finish_reason: "error", error_category: "credential_unavailable" } as const;

describe("conversationStats", () => {
  it("reads an empty record from a conversation no turn closed", () => {
    const thread = threadOf([userEntry("u1", "hi"), assistantEntry("a1", "…")], { running: true });
    expect(conversationStats(thread)).toEqual({
      models: [],
      context: null,
      summaries: null,
    });
  });

  it("counts turns per model in order of first use, its failed ones apart", () => {
    const stats = conversationStats(
      threadOf([...turn(1, FLASH), ...turn(2, { ...OPUS, ...FAILED }), ...turn(3, FLASH)]),
    );
    expect(stats.models).toEqual([
      { modelId: "mdl_flash", label: "DeepSeek V4.1 Flash", turns: 2, failed: 0 },
      { modelId: "mdl_opus", label: "Claude Opus 5", turns: 1, failed: 1 },
    ]);
  });

  it("names a model by the label its newest turn froze", () => {
    const stats = conversationStats(
      threadOf([
        ...turn(1, { model_id: "mdl_x", model_label: "Ancien nom" }),
        ...turn(2, { model_id: "mdl_x", model_label: "Nouveau nom" }),
      ]),
    );
    expect(stats.models[0]?.label).toBe("Nouveau nom");
  });

  it("reads the newest measured context", () => {
    const stats = conversationStats(
      threadOf([
        ...turn(1, {
          ...FLASH,
          context: { tokens: 40_000, window: 1_000_000, compact_at: 600_000 },
        }),
        ...turn(2, FLASH),
      ]),
    );
    expect(stats.context).toMatchObject({ tokens: 40_000, level: "ok" });
  });

  it("counts the summaries of the history, and names the last turn that made one", () => {
    const summarizing = (n: number, times: number) => {
      const [user, ...reply] = turn(n, FLASH);
      const steps = Array.from({ length: times }, (_, i) => stepEntry(`s${n}_${i}`, "compaction"));
      return [user!, ...steps, ...reply];
    };
    expect(conversationStats(threadOf(turn(1, FLASH))).summaries).toBeNull();
    expect(
      conversationStats(threadOf([...turn(1, FLASH), ...summarizing(2, 1), ...turn(3, FLASH)]))
        .summaries,
    ).toEqual({ count: 1, lastTurn: 2 });
    expect(
      conversationStats(
        threadOf([...summarizing(1, 1), ...turn(2, FLASH), ...summarizing(3, 2)], {
          running: true,
        }),
      ).summaries,
    ).toEqual({ count: 3, lastTurn: 3 });
  });
});
