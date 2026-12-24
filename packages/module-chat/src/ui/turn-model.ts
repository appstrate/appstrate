// SPDX-License-Identifier: Apache-2.0

/**
 * Which model answered a turn, read from its `turn_end` step — the one source, identical live and
 * after a reload. A reply no turn closed names no model: `null`, never a guess.
 */

import { agentsAloneAnswer, chatSourceOf, turnEndOf } from "./chat-thread.ts";
import { turnFailed } from "./turn-end.ts";

/**
 * The model signing the reply, frozen at write time, so it still names one whose org row is gone.
 * None signs a reply where agents alone speak: the words are theirs.
 */
export function turnModelLabel(message: unknown): string | null {
  const label = turnEndOf(message)?.modelLabel;
  return label === undefined || agentsAloneAnswer(message) ? null : label;
}

/** The connection that served the turn, frozen the same way; `null` when the turn names none. */
export function turnConnectionLabel(message: unknown): string | null {
  return turnEndOf(message)?.connectionLabel ?? null;
}

/** The sentence the badge reads out: a failed turn names its model but answered nothing. */
export function turnModelSentenceKey(message: unknown): "model.answeredBy" | "model.failedWith" {
  return turnFailed(turnEndOf(message)) ? "model.failedWith" : "model.answeredBy";
}

/**
 * `next` is one more reply of the same model (a turn its ended runs started): it holds the footer
 * for `message` too. A turn still running names no model yet and counts as the same one, so the
 * footer does not come and go; a settled reply naming none (a run's notice, an agent's answer) does
 * not, or the model would be named nowhere.
 */
export function sameModelContinues(message: unknown, next: unknown): boolean {
  const source = chatSourceOf(next);
  if (source?.role !== "assistant") return false;
  return (
    source.running ||
    (turnModelLabel(message) === turnModelLabel(next) &&
      turnConnectionLabel(message) === turnConnectionLabel(next))
  );
}

/** The org-model id a turn names; `null` when it carries none. */
export function turnModelId(message: unknown): string | null {
  return turnEndOf(message)?.modelId ?? null;
}

/** The model of the newest message that carries one; may name one that no longer exists. */
export function latestTurnModelId(messages: readonly unknown[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const id = turnModelId(messages[i]);
    if (id !== null) return id;
  }
  return null;
}
