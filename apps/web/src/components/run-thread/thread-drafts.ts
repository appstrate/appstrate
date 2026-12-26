// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import type { QuestionAnswer, QuestionReply } from "@appstrate/core/question";

interface AnswerDraft {
  drafts?: readonly QuestionAnswer[] | undefined;
  /** What settles the question from here is on its way, or `taken`: a `reply`, or its abandon. */
  sent?: { reply?: QuestionReply | undefined; taken: boolean } | undefined;
}

/** What the reader writes in a thread. */
export interface ThreadDrafts {
  message: string;
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, AnswerDraft>>;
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

const NONE: AnswerDraft = {};

export function useAnswerDraft(runId: string) {
  const [{ answers }, change] = useContext(ThreadDraftsContext);
  const write = (next: (draft: AnswerDraft) => AnswerDraft) =>
    change((drafts) => ({
      ...drafts,
      answers: { ...drafts.answers, [runId]: next(drafts.answers[runId] ?? NONE) },
    }));
  return [answers[runId] ?? NONE, write] as const;
}
