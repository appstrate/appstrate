// SPDX-License-Identifier: Apache-2.0

import type { Exchange, MessageRun } from "../../hooks/use-run-exchange";
import { branchTo, conversationThread, type ConversationTurn } from "../../lib/conversation-thread";
import { useDrawnEnd, useHeldEnd } from "./thread-drafts";

/** What is drawn of an exchange until it is known: its run alone. What it continues may be missing. */
const alone = ({ runs: [run] }: Exchange): ConversationTurn<MessageRun>[] => [
  { message: run!, gap: null, choices: [run!] },
];

/**
 * The branch of `exchange` its run `on` is on, from the first run to the `last`. `end`: the one a
 * message would follow, once that is known.
 */
export function useThread(exchange: Exchange, on: string) {
  const { runs, known } = exchange;
  const branchOf = (id: string) => conversationThread(runs, id);
  const held = useHeldEnd(runs);
  const has = (branch: ConversationTurn<MessageRun>[], id: string) =>
    branch.some(({ message }) => message.id === id);
  let turns = alone(exchange);
  if (known) {
    turns = branchOf(held ?? on);
    // The reader went to another branch.
    if (!has(turns, on)) turns = branchOf(on);
  }
  const last = turns[turns.length - 1]!.message;
  const end = useDrawnEnd(
    last.id,
    known,
    (drawn) => runs.some(({ id }) => id === drawn) && !has(branchOf(drawn), on),
  );
  return { ...exchange, turns, last, end };
}

export type Thread = ReturnType<typeof useThread>;

/** The branch of `exchange` that ends on its run `last`, and it alone: what a conversation of the chat is. */
export function useBranch(exchange: Exchange, last: MessageRun): Thread {
  const { runs, known } = exchange;
  const turns = known ? branchTo(runs, last.id) : alone(exchange);
  return { ...exchange, turns, last, end: useDrawnEnd(last.id, known, () => false) };
}
