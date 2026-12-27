// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useEffect } from "react";
import type { QuestionAnswer } from "@appstrate/core/question";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import type { MessageRun } from "../../hooks/use-run-conversation";

/** What the reader writes in a thread, and the run it goes after. */
export interface ThreadDrafts {
  message: string;
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
  /** The run the thread was last drawn to end on: what is written goes after it. */
  end: string | null;
  /** The run a message was just sent after, until the thread is drawn to end on another. */
  sent: string | null;
}

export const NO_THREAD_DRAFTS: ThreadDrafts = { message: "", answers: {}, end: null, sent: null };

/** Held by the page: its Journal comes and goes with its tab. */
export const ThreadDraftsContext = createContext<
  readonly [ThreadDrafts, (change: (drafts: ThreadDrafts) => ThreadDrafts) => void]
>([NO_THREAD_DRAFTS, () => {}]);

export function useMessageDraft() {
  const [{ message }, change] = useContext(ThreadDraftsContext);
  const write = (next: string) => change((drafts) => ({ ...drafts, message: next }));
  /** It went after the run `after`: the thread stays there until the run it launched opens. */
  const clear = (after: string) => change((drafts) => ({ ...drafts, message: "", sent: after }));
  return [message, write, clear] as const;
}

const NO_ANSWERS: readonly QuestionAnswer[] = [];

export function useAnswerDraft(runId: string) {
  const [{ answers }, change] = useContext(ThreadDraftsContext);
  const write = (next: readonly QuestionAnswer[]) =>
    change((drafts) => ({ ...drafts, answers: { ...drafts.answers, [runId]: next } }));
  return [answers[runId] ?? NO_ANSWERS, write] as const;
}

/**
 * The run of `runs` whose side the thread keeps to: the end last drawn, while a message or the answer
 * it waits on is being written after it.
 */
export function useHeldEnd(runs: readonly MessageRun[]): string | null {
  const [{ message, answers, end, sent }] = useContext(ThreadDraftsContext);
  const run = runs.find(({ id }) => id === end);
  if (!run) return null;
  const waits = run.status === "input_required" && !run.answered;
  const answering = waits && answersOf([], answers[run.id] ?? NO_ANSWERS) !== null;
  return message.trim() || answering || sent === run.id ? run.id : null;
}

/** Records the run the thread is drawn to end on; `null` while its exchange is not known. */
export function useDrawnEnd(id: string | null) {
  const [, change] = useContext(ThreadDraftsContext);
  useEffect(() => {
    if (id === null) return;
    change((drafts) => (drafts.end === id ? drafts : { ...drafts, end: id, sent: null }));
  }, [id, change]);
}
