// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import type { QuestionAnswer } from "@appstrate/core/question";

/** What the reader writes in a thread. */
export interface ThreadDrafts {
  message: string;
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
}

export const NO_THREAD_DRAFTS: ThreadDrafts = { message: "", answers: {} };

/** Held by the page: its Journal comes and goes with its tab. */
export const ThreadDraftsContext = createContext<
  readonly [ThreadDrafts, (change: (drafts: ThreadDrafts) => ThreadDrafts) => void]
>([NO_THREAD_DRAFTS, () => {}]);

export function useMessageDraft() {
  const [{ message }, change] = useContext(ThreadDraftsContext);
  const write = (next: string) => change((drafts) => ({ ...drafts, message: next }));
  return [message, write] as const;
}

const NO_ANSWERS: readonly QuestionAnswer[] = [];

export function useAnswerDraft(runId: string) {
  const [{ answers }, change] = useContext(ThreadDraftsContext);
  const write = (next: readonly QuestionAnswer[]) =>
    change((drafts) => ({ ...drafts, answers: { ...drafts.answers, [runId]: next } }));
  return [answers[runId] ?? NO_ANSWERS, write] as const;
}
