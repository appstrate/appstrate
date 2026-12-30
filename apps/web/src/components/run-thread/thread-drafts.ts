// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useLayoutEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { QuestionAnswer } from "@appstrate/core/question";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import { usePermissions } from "../../hooks/use-permissions";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRun } from "../../hooks/use-runs";

/** A file of the message being written, from the moment it is chosen. */
export interface DraftFile {
  id: string;
  /** The field of the agent's input it goes to. */
  field: string;
  file: File;
  /** Once uploaded. */
  uri?: string;
  /** Why it does not go with the message. */
  error?: string;
  upload: AbortController;
}

/** A message not sent yet. */
interface MessageDraft {
  message: string;
  files: readonly DraftFile[];
  /** The other fields the person set, by name; `undefined` for one they are emptying. */
  settings: Readonly<Record<string, unknown>>;
}

/** What the reader writes in a thread, and the run it goes after. */
interface ThreadDrafts extends MessageDraft {
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
  /** The run the thread was last drawn to end on. */
  end: string | null;
  /** The run a message was just sent after, until the thread is drawn to end on another. */
  sent: string | null;
  /** The message goes after another run than the one it was written for, which its reader did not choose. */
  moved: boolean;
}

const NOTHING: MessageDraft = { message: "", files: [], settings: {} };

export const createThreadDrafts = () =>
  createStore<ThreadDrafts>()(() => ({
    ...NOTHING,
    answers: {},
    end: null,
    sent: null,
    moved: false,
  }));

/** Whether there is something to send: a refused file is not, nor an emptied field. */
export const writesMessage = ({ message, files, settings }: MessageDraft) =>
  message.trim() !== "" ||
  files.some(({ error }) => !error) ||
  Object.values(settings).some((value) => value !== undefined);

/** Held by the page for one exchange, whichever of its runs is shown. */
export const ThreadDraftsContext = createContext<ReturnType<typeof createThreadDrafts> | null>(
  null,
);

const useThreadDrafts = () => useContext(ThreadDraftsContext)!;

/** The run the thread was last drawn to end on; `null` until its exchange is known. */
export const useThreadEnd = () => useStore(useThreadDrafts(), (held) => held.end);

export function useMessageDraft() {
  const drafts = useThreadDrafts();
  const message = useStore(drafts, (held) => held.message);
  const files = useStore(drafts, (held) => held.files);
  const settings = useStore(drafts, (held) => held.settings);
  const change = (to: (held: MessageDraft) => Partial<MessageDraft>) =>
    drafts.setState((held) => {
      const next = { ...held, ...to(held) };
      return { ...next, moved: held.moved && writesMessage(next) };
    });
  return {
    message,
    files,
    settings,
    change,
    /** Once sent after the run `after`; `textOnly`: the rest did not go, and stays. */
    clear: (after: string, textOnly: boolean) =>
      drafts.setState(
        textOnly
          ? { message: "", sent: after, moved: false }
          : { ...NOTHING, sent: after, moved: false },
      ),
  };
}

/** Gives up what is still uploaded for a message that will not be sent. */
export const abandonUploads = (drafts: ReturnType<typeof createThreadDrafts>) => {
  for (const { upload } of drafts.getState().files) upload.abort();
};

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
  const writes = useStore(drafts, writesMessage);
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

/**
 * Records the run the thread is drawn to end on (`null` while its exchange is not known), and says
 * whether the message has `moved`: the run it was to follow is no longer `drawn`, and its reader did
 * not leave it for another branch (`left`).
 */
export function useDrawnEnd(
  id: string | null,
  drawn: (end: string) => boolean,
  left: (end: string) => boolean,
): boolean {
  const drafts = useThreadDrafts();
  const end = useStore(drafts, (held) => held.end);
  const writes = useStore(drafts, writesMessage);
  let moved = useStore(drafts, (held) => held.moved);
  // Said as the new end is drawn, not after: a key pressed in between would send.
  if (id !== null && end !== null && !drawn(end)) moved = writes && !left(end);
  useLayoutEffect(() => {
    if (id !== null && id !== drafts.getState().end)
      drafts.setState({ end: id, sent: null, moved });
  }, [id, moved, drafts]);
  return moved;
}
