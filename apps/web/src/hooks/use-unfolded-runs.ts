// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { conversationKey, heldConversation, runRowKey } from "../lib/run-conversation";
import { toggleValue } from "../lib/toggle-value";
import { useRunConversations, type MessageRun } from "./use-run-conversation";
import {
  runsAwaited,
  runsBelow,
  useRunTrees,
  type RunsAwaited,
  type RunsBelow,
} from "./use-run-tree";

/** The other messages of a line's conversation, newest first, or what stands for them. */
interface MessagesBelow extends RunsAwaited {
  rows: MessageRun[];
}

export interface RunUnfolding {
  /** A line unfolds: every row keeps the room of the button that unfolds one. */
  gutter: boolean;
  holds: (run: EnrichedRun) => { subRuns: boolean; messages: boolean };
  /** By the row's `runRowKey`. */
  isUnfolded: (key: string) => boolean;
  toggle: (key: string) => void;
  /** What an unfolded line shows: the sub-runs of its run, then the messages. */
  below: (run: EnrichedRun) => { subRuns: RunsBelow; messages: MessagesBelow };
}

/**
 * Which lines of a list are unfolded, and what is under them: one read per unfolded tree or
 * conversation. Without `roots` the list is flat: its sub-runs are lines, only messages unfold.
 * `chat`: the list holds the messages of the reader's chat.
 */
export function useUnfoldedRuns(
  runs: readonly EnrichedRun[],
  { roots, chat }: { roots: boolean; chat?: boolean },
): RunUnfolding {
  const [unfolded, setUnfolded] = useState<string[]>([]);
  const isUnfolded = (key: string) => unfolded.includes(key);
  const holds = (run: EnrichedRun) => ({
    subRuns: roots && Boolean(run.sub_runs),
    messages: heldConversation(run) !== null,
  });
  const open = runs.filter((run) => isUnfolded(runRowKey({ kind: "line", run })));
  const launchers = open.filter((run) => holds(run).subRuns);
  const talks = open.filter((run) => holds(run).messages);
  const trees = useRunTrees(launchers.map((run) => run.id));
  const conversations = useRunConversations(talks.map(conversationKey), chat);

  const messagesBelow = (run: EnrichedRun): MessagesBelow => {
    const read = conversations[talks.indexOf(run)];
    if (read?.data) return { rows: read.data.filter(({ id }) => id !== run.id), loading: 0 };
    return { rows: [], ...runsAwaited(read, (run.conversation?.total ?? 0) - 1) };
  };

  return {
    gutter: runs.some((run) => Object.values(holds(run)).some(Boolean)),
    holds,
    isUnfolded,
    toggle: (key) => setUnfolded((current) => toggleValue(current, key)),
    below: (run) => ({
      subRuns: runsBelow(trees[launchers.indexOf(run)], run, {
        expected: run.sub_runs?.total ?? 0,
        isUnfolded: (id) => isUnfolded(runRowKey({ kind: "sub", run: { id } })),
      }),
      messages: messagesBelow(run),
    }),
  };
}
