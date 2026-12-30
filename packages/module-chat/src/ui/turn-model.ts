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

/** A failed turn names its model, which answered nothing. */
export function turnModelFailed(message: unknown): boolean {
  return turnFailed(turnEndOf(message));
}

/**
 * Whether `next`, the reply that goes on from `message`, signs for both: the same model answered,
 * through the same connection. One still running names none yet and counts as the same.
 */
export function signsForBoth(message: unknown, next: unknown): boolean {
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
