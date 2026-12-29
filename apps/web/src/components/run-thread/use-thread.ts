// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useExchange, type MessageRun } from "../../hooks/use-run-conversation";
import { conversationThread, type ConversationTurn } from "../../lib/conversation-thread";
import { useDrawnEnd, useHeldEnd } from "./thread-drafts";

/**
 * The branch `run` is on in its exchange, from the first run to the last (`turns`), and what of it is
 * drawn (`start` to `end`): `run` alone as the page opens, then all there is between the runs shown.
 * `moved`: what is written would go after another run than the one it was written for.
 */
export function useThread(run: EnrichedRun) {
  const exchange = useExchange(run);
  const held = useHeldEnd(exchange.runs);
  const has = (branch: ConversationTurn<MessageRun>[], id: string) =>
    branch.some(({ message }) => message.id === id);
  // What it continues is missing from a list that was read, never for want of one.
  let turns: ConversationTurn<MessageRun>[] = [{ message: run, gap: null, choices: [run] }];
  if (exchange.known) {
    turns = conversationThread(exchange.runs, held ?? run.id);
    // The reader went to another branch.
    if (!has(turns, run.id)) turns = conversationThread(exchange.runs, run.id);
  }
  const moved = useDrawnEnd(
    exchange.known ? turns[turns.length - 1]!.message.id : null,
    (end) => has(turns, end),
    (end) =>
      exchange.runs.some(({ id }) => id === end) &&
      !has(conversationThread(exchange.runs, end), run.id),
  );

  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set([run.id]));
  const shown = seen.has(run.id) ? seen : new Set([...seen, run.id]);
  if (shown !== seen) setSeen(shown);
  const isShown = turns.map(({ message }) => shown.has(message.id));

  return {
    ...exchange,
    turns,
    moved,
    /** Its exchange holds no other run: nothing to tell it from. Its own read says so, before theirs. */
    single: turns.length === 1 && (run.conversation?.total ?? 1) === 1,
    start: isShown.indexOf(true),
    end: isShown.lastIndexOf(true) + 1,
    show: (more: readonly ConversationTurn<MessageRun>[]) =>
      setSeen(new Set([...shown, ...more.map(({ message }) => message.id)])),
  };
}

export type Thread = ReturnType<typeof useThread>;
