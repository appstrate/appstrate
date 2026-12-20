// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/turn-model.ts` — reading back which model answered a turn, off its `turn_end` step.
 *
 * The cases that matter are the absent ones: a user message and a reply no turn closed. Both
 * must read as "no model", never as a default, because the badge that consumes this renders
 * whatever it is handed.
 */

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { ChatThreadMessage } from "../src/ui/chat-thread.ts";
import {
  latestTurnModelId,
  turnConnectionLabel,
  turnModelLabel,
  turnModelSentenceKey,
} from "../src/ui/turn-model.ts";
import { assistantEntry, threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";

/** The reply of one closed turn, its `turn_end` carrying `model` and `extra`. */
function reply(model?: { id: string; label: string }, extra: Record<string, unknown> = {}) {
  return last(
    threadOf([
      userEntry("u", "hi"),
      assistantEntry("a", "ok"),
      turnEndEntry("e", {
        ...(model ? { model_id: model.id, model_label: model.label } : {}),
        ...extra,
      }),
    ]),
  );
}

function last(thread: readonly ChatThreadMessage[]): ChatThreadMessage {
  const message = thread[thread.length - 1];
  if (!message) throw new Error("empty thread");
  return message;
}

function turn(n: number, model?: { id: string; label: string }): PublicTranscriptEntry[] {
  return [
    userEntry(`u${n}`, "hi"),
    assistantEntry(`a${n}`, "ok"),
    turnEndEntry(`e${n}`, model ? { model_id: model.id, model_label: model.label } : {}),
  ];
}

const OPUS = { id: "mdl_opus", label: "Claude Opus 5" };
const SONNET = { id: "mdl_sonnet", label: "Claude Sonnet 5" };

describe("reading a turn's model", () => {
  it("returns the id and the frozen label", () => {
    const message = reply(OPUS);
    expect(latestTurnModelId([message])).toBe("mdl_opus");
    expect(turnModelLabel(message)).toBe("Claude Opus 5");
  });

  it("returns the connection that served the turn, null when it names none", () => {
    expect(turnConnectionLabel(reply(OPUS, { connection_label: "Team key" }))).toBe("Team key");
    expect(turnConnectionLabel(reply(OPUS))).toBeNull();
  });

  it("returns null for a turn that carries no model", () => {
    const message = reply();
    expect(latestTurnModelId([message])).toBeNull();
    expect(turnModelLabel(message)).toBeNull();
  });

  it("returns null for a message no turn closed", () => {
    // Every user message, and a reply still being written.
    const [user, running] = threadOf([userEntry("u", "hi"), assistantEntry("a", "…")], {
      running: true,
    });
    for (const message of [user, running]) {
      expect(latestTurnModelId([message])).toBeNull();
      expect(turnModelLabel(message)).toBeNull();
    }
  });

  it("says a failed turn failed with its model, not that the model answered", () => {
    // The `turn_end` closes failed turns too, and is read the same after a reload.
    expect(turnModelSentenceKey(reply(OPUS))).toBe("model.answeredBy");
    expect(turnModelSentenceKey(reply(OPUS, { finish_reason: "error" }))).toBe("model.failedWith");
    // Same verdict as the error alert under it (`turnFailed`): a turn cut by
    // the deadline while failing failed; one that simply ran out of clock did not.
    expect(
      turnModelSentenceKey(
        reply(OPUS, { finish_reason: "deadline", error_category: "rate_limited" }),
      ),
    ).toBe("model.failedWith");
    expect(turnModelSentenceKey(reply(OPUS, { finish_reason: "deadline" }))).toBe(
      "model.answeredBy",
    );
  });
});

describe("the model a conversation is on", () => {
  it("is the model of its NEWEST turn, not its first", () => {
    // The whole point: a conversation that switched models continues on the one
    // it switched to. Reading the first turn would re-seed the picker to a
    // model the user deliberately left.
    expect(latestTurnModelId(threadOf([...turn(1, OPUS), ...turn(2, SONNET)]))).toBe("mdl_sonnet");
  });

  it("skips messages carrying no model instead of treating them as a reset", () => {
    // A run's notice lands between turns as a reply of its own, which no turn closed;
    // it must not erase what the conversation is on.
    const thread = threadOf([...turn(1, OPUS), assistantEntry("n", "your run finished")]);
    expect(thread).toHaveLength(3);
    expect(latestTurnModelId(thread)).toBe("mdl_opus");
  });

  it("is null for a conversation with no model anywhere", () => {
    expect(latestTurnModelId([])).toBeNull();
    expect(latestTurnModelId(threadOf(turn(1)))).toBeNull();
  });
});
