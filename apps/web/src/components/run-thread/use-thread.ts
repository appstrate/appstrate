// SPDX-License-Identifier: Apache-2.0

import type { Exchange, MessageRun } from "../../hooks/use-run-conversation";
import { conversationThread, type ConversationTurn } from "../../lib/conversation-thread";
import { useDrawnEnd, useHeldEnd } from "./thread-drafts";

/**
 * The branch of `exchange` its run `on` is on, from the first run to the `last`: that run alone until
 * the others are known. `moved`: what is written would go after another run than the one it was written
 * for.
 */
export function useThread(exchange: Exchange, on: string) {
  const { runs, known } = exchange;
  const held = useHeldEnd(runs);
  const has = (branch: ConversationTurn<MessageRun>[], id: string) =>
    branch.some(({ message }) => message.id === id);
  // What it continues is missing from a list that was read, never for want of one.
  const alone = runs[0]!;
  let turns: ConversationTurn<MessageRun>[] = [{ message: alone, gap: null, choices: [alone] }];
  if (known) {
    turns = conversationThread(runs, held ?? on);
    // The reader went to another branch.
    if (!has(turns, on)) turns = conversationThread(runs, on);
  }
  const last = turns[turns.length - 1]!.message;
  const moved = useDrawnEnd(
    known ? last.id : null,
    (end) => has(turns, end),
    (end) => runs.some(({ id }) => id === end) && !has(conversationThread(runs, end), on),
  );
  return { ...exchange, turns, last, moved };
}

export type Thread = ReturnType<typeof useThread>;
