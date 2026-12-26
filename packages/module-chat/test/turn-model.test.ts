// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/turn-model.ts` — reading back which model answered a turn, off its `turn_end` step.
 *
 * The cases that matter are the absent ones: a user message and a reply no turn closed. Both
 * must read as "no model", never as a default, because the badge that consumes this renders
 * whatever it is handed.
 */

import { describe, expect, it } from "bun:test";
import type { ChatThreadMessage } from "../src/ui/chat-thread.ts";
import {
  turnConnectionLabel,
  turnModelId,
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

const OPUS = { id: "mdl_opus", label: "Claude Opus 5" };

describe("reading a turn's model", () => {
  it("returns the id and the frozen label", () => {
    const message = reply(OPUS);
    expect(turnModelId(message)).toBe("mdl_opus");
    expect(turnModelLabel(message)).toBe("Claude Opus 5");
  });

  it("returns the connection that served the turn, null when it names none", () => {
    expect(turnConnectionLabel(reply(OPUS, { connection_label: "Team key" }))).toBe("Team key");
    expect(turnConnectionLabel(reply(OPUS))).toBeNull();
  });

  it("returns null for a turn that carries no model", () => {
    const message = reply();
    expect(turnModelId(message)).toBeNull();
    expect(turnModelLabel(message)).toBeNull();
  });

  it("returns null for a message no turn closed", () => {
    // Every user message, and a reply still being written.
    const [user, running] = threadOf([userEntry("u", "hi"), assistantEntry("a", "…")], {
      running: true,
    });
    for (const message of [user, running]) {
      expect(turnModelId(message)).toBeNull();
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
