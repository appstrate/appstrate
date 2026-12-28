// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { QuestionAnswer } from "@appstrate/core/question";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import { usePermissions } from "../../hooks/use-permissions";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRun } from "../../hooks/use-runs";

/** What the reader writes in a thread, and the run it goes after. */
interface ThreadDrafts {
  message: string;
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
  /** The run the thread was last drawn to end on. */
  end: string | null;
  /** The run a message was just sent after, until the thread is drawn to end on another. */
  sent: string | null;
}

export const createThreadDrafts = () =>
  createStore<ThreadDrafts>()(() => ({ message: "", answers: {}, end: null, sent: null }));

/** Held by the page: its Journal comes and goes with its tab. */
export const ThreadDraftsContext = createContext<ReturnType<typeof createThreadDrafts> | null>(
  null,
);

const useThreadDrafts = () => useContext(ThreadDraftsContext)!;

export function useMessageDraft() {
  const drafts = useThreadDrafts();
  const message = useStore(drafts, (held) => held.message);
  const write = (next: string) => drafts.setState({ message: next });
  const clear = (after: string) => drafts.setState({ message: "", sent: after });
  return [message, write, clear] as const;
}

const NO_ANSWERS: readonly QuestionAnswer[] = [];

export function useAnswerDraft(runId: string) {
  const drafts = useThreadDrafts();
  const answers = useStore(drafts, (held) => held.answers[runId] ?? NO_ANSWERS);
  const write = (next: readonly QuestionAnswer[]) =>
    drafts.setState((held) => ({ answers: { ...held.answers, [runId]: next } }));
  return [answers, write] as const;
}

/**
 * The run of `runs` whose side the thread keeps to, the end last drawn: while a message is written
 * that may follow it, or the answer it waits on, or until the run a message launched after it is there.
 */
export function useHeldEnd(runs: readonly MessageRun[]): string | null {
  const drafts = useThreadDrafts();
  const end = useStore(drafts, (held) => held.end);
  const writes = useStore(drafts, (held) => held.message.trim() !== "");
  const answers = useStore(
    drafts,
    (held) => held.end !== null && answersOf([], held.answers[held.end] ?? NO_ANSWERS) !== null,
  );
  const sent = useStore(drafts, (held) => held.sent === held.end);
  // Followed from the start, as the box does: from the first character on, it would be read again.
  const mayLaunch = usePermissions().can("agents:run");
  const { data: accepts } = useRun((mayLaunch && end) || undefined, {
    select: ({ can_message }) => can_message,
  });

  const run = runs.find(({ id }) => id === end);
  if (!run) return null;
  const follows = writes && accepts !== false;
  const replies = answers && run.status === "input_required" && !run.answered;
  return follows || replies || sent ? end : null;
}

/** Records the run the thread is drawn to end on; `null` while its exchange is not known. */
export function useDrawnEnd(id: string | null) {
  const drafts = useThreadDrafts();
  useEffect(() => {
    if (id !== null && id !== drafts.getState().end) drafts.setState({ end: id, sent: null });
  }, [id, drafts]);
}
