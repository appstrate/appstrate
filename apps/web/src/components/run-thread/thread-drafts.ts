// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { QuestionAnswer } from "@appstrate/core/question";
import { isWritten, moveAbove } from "@appstrate/ui/composer/drafts";
import type { Composer } from "@appstrate/ui/composer/use-composer";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import type { EnrichedRun } from "@appstrate/shared-types";
import { usePermissions } from "../../hooks/use-permissions";
import type { MessageRun } from "../../hooks/use-run-exchange";
import { useRun } from "../../hooks/use-runs";
import { drafts } from "../../stores/composer-drafts";

/** What the reader prepares in a thread besides its message, which is the page's (`drafts`). */
interface ThreadDrafts {
  /** Of its message. */
  draftKey: string;
  /** The parameters the person set, by name; `undefined` for one they are emptying. */
  settings: Readonly<Record<string, unknown>>;
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
  /** The run the thread was last drawn to end on. */
  end: string | null;
  /** The run this page just launched, until the thread is drawn to end on it. */
  launched: string | null;
  /** Of its message box: takes the files dropped anywhere on the thread. */
  attach: Composer["attach"];
}

export const createThreadDrafts = (draftKey: string) =>
  createStore<ThreadDrafts>()(() => ({
    draftKey,
    settings: {},
    answers: {},
    end: null,
    launched: null,
    attach: null,
  }));

/** Held by the page for one exchange, whichever of its runs is shown. */
export const ThreadDraftsContext = createContext<ReturnType<typeof createThreadDrafts> | null>(
  null,
);

export const useThreadDrafts = () => useContext(ThreadDraftsContext)!;

/** What the thread tells the chat about the conversation it is. */
interface ThreadConversation {
  id: string;
  /** The chat holds it. Until then its first message alone opens it: a relaunch has none to move. */
  stored: boolean;
  /** A message leaves. */
  onSending: () => void;
  /** `run` was just launched as its next message. */
  onSent: (run: EnrichedRun) => void;
  /** A message was refused, or its answer lost: the conversation may hold more than is drawn. */
  onFailed: () => void;
}

/** The conversation of the chat the thread is; `null` on a run's page. */
export const ThreadConversationContext = createContext<ThreadConversation | null>(null);

/** Whether a message is written. */
export function useIsWritten(): boolean {
  const draftKey = useStore(useThreadDrafts(), (held) => held.draftKey);
  const written = () => isWritten(drafts.get(draftKey));
  return useSyncExternalStore(drafts.subscribe, written, written);
}

/** Ends the message, and the parameters set for it. */
export function useEndMessage() {
  const thread = useThreadDrafts();
  return () => {
    drafts.end(thread.getState().draftKey);
    thread.setState({ settings: {} });
  };
}

/** Keeps the message of `thread` under `draftKey` from now on, above what was begun there. */
export function moveMessage(thread: ReturnType<typeof createThreadDrafts>, draftKey: string) {
  moveAbove(drafts, thread.getState().draftKey, draftKey);
  thread.setState({ draftKey });
}

const NO_ANSWERS: readonly QuestionAnswer[] = [];

export function useAnswerDraft(runId: string) {
  const thread = useThreadDrafts();
  const answers = useStore(thread, (held) => held.answers[runId] ?? NO_ANSWERS);
  const write = (next: readonly QuestionAnswer[]) =>
    thread.setState((held) => ({ answers: { ...held.answers, [runId]: next } }));
  return [answers, write] as const;
}

/**
 * The run of `runs` whose side the thread keeps to, the end last drawn: while a message is written
 * that may follow it, or the answer it waits on, or until the run just launched is there.
 */
export function useHeldEnd(runs: readonly MessageRun[]): string | null {
  const thread = useThreadDrafts();
  const end = useStore(thread, (held) => held.end);
  const isSet = useStore(thread, ({ settings }) =>
    Object.values(settings).some((value) => value !== undefined),
  );
  const writes = useIsWritten() || isSet;
  const answers = useStore(
    thread,
    (held) => held.end !== null && answersOf([], held.answers[held.end] ?? NO_ANSWERS) !== null,
  );
  const launched = useStore(thread, (held) => held.launched);
  // Followed from the start, as the box does: from the first character on, it would be read again.
  const mayLaunch = usePermissions().can("agents:run");
  const { data: accepts } = useRun((mayLaunch && end) || undefined, {
    select: ({ can_message }) => can_message,
  });

  const run = runs.find(({ id }) => id === end);
  if (!run) return null;
  const follows = writes && accepts !== false;
  const replies = answers && run.status === "input_required" && !run.answered;
  const launches = launched !== null && !runs.some(({ id }) => id === launched);
  return follows || replies || launches ? end : null;
}

/**
 * Records the run `id` the thread is drawn to end on once its exchange is `known`, and answers the one
 * a message would follow. What is written goes on from there when its reader went to another branch
 * (`left`), when this page launched that run, or when it was begun before the exchange was known; else
 * it stays dated.
 */
export function useDrawnEnd(
  id: string,
  known: boolean,
  left: (end: string) => boolean,
): string | undefined {
  const thread = useThreadDrafts();
  const draftKey = useStore(thread, (held) => held.draftKey);
  const end = useStore(thread, (held) => held.end);
  const launched = useStore(thread, (held) => held.launched);
  // What another visit left is of its own time.
  const [begins] = useState(() => !isWritten(drafts.get(draftKey)));
  const last = known ? id : end;
  const isLaunched = last === launched;
  const follows = isLaunched || (end === null ? begins : left(end));
  useLayoutEffect(() => {
    if (last === null || (last === end && !isLaunched)) return;
    if (follows) drafts.follow(draftKey, last);
    thread.setState({ end: last, launched: null });
  }, [last, end, isLaunched, follows, draftKey, thread]);
  return last ?? (begins ? id : undefined);
}
