// SPDX-License-Identifier: Apache-2.0

import type { Exchange, MessageRun } from "../../hooks/use-run-conversation";
import { conversationThread, type ConversationTurn } from "../../lib/conversation-thread";
import { useDrawnEnd, useHeldEnd } from "./thread-drafts";

/**
 * The branch of `exchange` its run `on` is on, from the first run to the `last`: that run alone until
 * the others are known. `ends`: which runs it may end on (`conversationThread`). `moved`: what is
 * written would go after another run than the one it was written for.
 */
export function useThread(
  exchange: Exchange,
  on: string,
  ends?: (run: MessageRun, from: MessageRun) => boolean,
) {
  const { runs, known } = exchange;
  const branchOf = (id: string) => conversationThread(runs, id, ends);
  const held = useHeldEnd(runs);
  const has = (branch: ConversationTurn<MessageRun>[], id: string) =>
    branch.some(({ message }) => message.id === id);
  // What it continues is missing from a list that was read, never for want of one.
  const alone = runs[0]!;
  let turns: ConversationTurn<MessageRun>[] = [{ message: alone, gap: null, choices: [alone] }];
  if (known) {
    turns = branchOf(held ?? on);
    // The reader went to another branch.
    if (!has(turns, on)) turns = branchOf(on);
  }
  const last = turns[turns.length - 1]!.message;
  const moved = useDrawnEnd(
    known ? last.id : null,
    (end) => runs.some(({ id }) => id === end) && !has(branchOf(end), on),
  );
  return { ...exchange, turns, last, moved };
}

export type Thread = ReturnType<typeof useThread>;
