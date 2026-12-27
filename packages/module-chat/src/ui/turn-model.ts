// SPDX-License-Identifier: Apache-2.0

/**
 * Which model answered a turn, read from its `turn_end` step — the one source, identical live and
 * after a reload. A reply no turn closed names no model: `null`, never a guess.
 */

import { agentsAloneAnswer, turnEndOf } from "./chat-thread.ts";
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

/** The org-model id a turn names; `null` when it carries none. */
export function turnModelId(message: unknown): string | null {
  return turnEndOf(message)?.modelId ?? null;
}
