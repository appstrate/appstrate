// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useLayoutEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { QuestionAnswer } from "@appstrate/core/question";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import type { NewMessage } from "@appstrate/module-chat/ui";
import type { EnrichedRun } from "@appstrate/shared-types";
import { usePermissions } from "../../hooks/use-permissions";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRun } from "../../hooks/use-runs";

/** A file of the message being written, from the moment it is chosen. */
export interface DraftFile {
  id: string;
  /** The field of the agent's input it goes to; `null` until one takes it: it does not go yet. */
  field: string | null;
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

/** What the reader writes in a thread, and the run it was written for. */
interface ThreadDrafts extends MessageDraft {
  /** By the id of the run that asks. */
  answers: Readonly<Record<string, readonly QuestionAnswer[]>>;
  /** The run the thread was last drawn to end on. */
  end: string | null;
  /** The run the message is written for: `end`, until that one changes under it. */
  after: string | null;
  /** The run this page just launched, until the thread is drawn to end on it. */
  launched: string | null;
}

const NOTHING: MessageDraft = { message: "", files: [], settings: {} };

/** `file` in the message, for no field yet. */
export const unplacedFile = (file: File): DraftFile => ({
  id: crypto.randomUUID(),
  field: null,
  file,
  upload: new AbortController(),
});

/** `start`: what the message begins with. */
export const createThreadDrafts = (start?: NewMessage | null) =>
  createStore<ThreadDrafts>()(() => ({
    ...NOTHING,
    ...(start && { message: start.text, files: start.files.map(unplacedFile) }),
    answers: {},
    end: null,
    after: null,
    launched: null,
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

export const useThreadDrafts = () => useContext(ThreadDraftsContext)!;

/** What the thread tells the chat about the conversation it is. */
interface ThreadConversation {
  id: string;
  /** `run` was just launched as its next message. */
  onSent: (run: EnrichedRun) => void;
  /** A message was refused, or its answer lost: the conversation may hold more than is drawn. */
  onFailed: () => void;
}

/** The conversation of the chat the thread is; `null` on a run's page. */
export const ThreadConversationContext = createContext<ThreadConversation | null>(null);

export function useMessageDraft() {
  const drafts = useThreadDrafts();
  const message = useStore(drafts, (held) => held.message);
  const files = useStore(drafts, (held) => held.files);
  const settings = useStore(drafts, (held) => held.settings);
  return {
    message,
    files,
    settings,
    change: (to: (held: MessageDraft) => Partial<MessageDraft>) => drafts.setState(to),
    clear: () => drafts.setState(NOTHING),
  };
}

/** Gives up what is still uploaded for a message that will not be sent: its files have no field again. */
export const abandonUploads = (drafts: ReturnType<typeof createThreadDrafts>) => {
  const { files } = drafts.getState();
  for (const { upload } of files) upload.abort();
  drafts.setState({ files: files.map(({ file }) => unplacedFile(file)) });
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
 * that may follow it, or the answer it waits on, or until the run just launched is there.
 */
export function useHeldEnd(runs: readonly MessageRun[]): string | null {
  const drafts = useThreadDrafts();
  const end = useStore(drafts, (held) => held.end);
  const writes = useStore(drafts, writesMessage);
  const answers = useStore(
    drafts,
    (held) => held.end !== null && answersOf([], held.answers[held.end] ?? NO_ANSWERS) !== null,
  );
  const launched = useStore(drafts, (held) => held.launched);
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
 * Records the run the thread is drawn to end on (`null` while its exchange is not known), and says
 * whether the message has `moved`: it was written for another one, and neither its reader, gone to
 * another branch (`left`), nor a launch of this page changed it.
 */
export function useDrawnEnd(id: string | null, left: (end: string) => boolean): boolean {
  const drafts = useThreadDrafts();
  const end = useStore(drafts, (held) => held.end);
  const after = useStore(drafts, (held) => held.after);
  const launched = useStore(drafts, (held) => held.launched);
  const writes = useStore(drafts, writesMessage);
  const last = id ?? end;
  const chosen = last === launched || (end !== null && left(end));
  // Said as the new end is drawn, not after: a key pressed in between would send.
  const writtenFor = writes && !chosen ? (after ?? last) : last;
  useLayoutEffect(() => {
    const held = drafts.getState();
    if (last !== held.end || writtenFor !== held.after)
      drafts.setState({ end: last, after: writtenFor, launched: null });
  }, [last, writtenFor, drafts]);
  return writtenFor !== last;
}

/** {@link useDrawnEnd} of a thread that has no run yet: one that comes otherwise than by its message is after it. */
export const useNoRunDrawn = () => void useDrawnEnd("", () => false);
