// SPDX-License-Identifier: Apache-2.0

/**
 * Going back in a conversation, as its thread offers it: another version of a message (edited, tried
 * again, answered otherwise), the answer to a question, and which version is on screen. The
 * conversation's runtime does it (`use-conversation-runtime.ts`); the messages read it here.
 */

import { createContext, useContext, useEffect } from "react";
import { useAui, useAuiState, type CompleteAttachment } from "@assistant-ui/react";
import type { MessageVersions } from "@appstrate/core/chat-contract";
import type { QuestionAnswer } from "@appstrate/core/question";
import type { AgentAnswerPart } from "@appstrate/core/transcript";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { presentationMethod } from "@appstrate/ui/transcript/tool-presentation";
import { replyItems, type ChatThreadMessage } from "./chat-thread.ts";
import { useLatest } from "./use-latest.ts";

/** What was typed in a message, and not sent. */
export interface KeptDraft {
  text: string;
  attachments: readonly CompleteAttachment[];
}

/** The person's own words in the answers to a question; `null` for none. */
export function ownWords(answers: readonly QuestionAnswer[]): KeptDraft | null {
  const text = answers.flatMap(({ text }) => text?.trim() || []).join("\n\n");
  return text ? { text, attachments: [] } : null;
}

export interface ConversationPathActions {
  /** The messages on screen that have several versions. */
  versions: readonly MessageVersions[];
  /** Nothing of this is offered: a message runs, another version is on its way, or the reader may not write. */
  locked: boolean;
  /** The version on its way to the screen. */
  switchingTo: string | null;
  /** The version that could not be shown. */
  failedSwitch: string | null;
  show: (turnId: string) => void;
  /** Says the message `turnId` again as it was. */
  tryAgain: (turnId: string) => void;
  /** Gives the answer `given`, in place of the message `replaces` when that one held another. */
  answer: (given: AgentAnswerPart, replaces?: string) => void;
  /** Sends the refused send `localId` again. */
  resend: (localId: string) => void;
  /** Forgets the refused send `localId`. */
  dismiss: (localId: string) => void;
  /** Hands a draft whose place in the thread is gone to the composer. */
  keepDraft: (draft: KeptDraft) => void;
  /** The composer holds such a draft. */
  draftKept: boolean;
  /** How many questions the assistant's card waits on, `0` for none: the next message answers them. */
  asked: number;
  /** Whether something was done since the message `turnId`: going back does not undo it. */
  didSince: (turnId: string) => boolean;
}

/** Outside a conversation. */
export const INERT_PATH: ConversationPathActions = {
  versions: [],
  locked: true,
  switchingTo: null,
  failedSwitch: null,
  show: () => {},
  tryAgain: () => {},
  answer: () => {},
  resend: () => {},
  dismiss: () => {},
  keepDraft: () => {},
  draftKept: false,
  asked: 0,
  didSince: () => false,
};

const PathContext = createContext(INERT_PATH);

export const ConversationPathProvider = PathContext.Provider;

export const useConversationPath = () => useContext(PathContext);

/** Hands what `getDraft` gives, if anything, to the composer when the thread leaves the message it is in. */
export function useDraftKeptWhenGone(getDraft: () => KeptDraft | null) {
  const aui = useAui();
  const getKeepDraft = useLatest(useConversationPath().keepDraft);
  const messageId = useAuiState((s) => s.message.id);
  useEffect(
    () => () => {
      const { messages } = aui.thread().getState();
      const draft = messages.some(({ id }) => id === messageId) ? null : getDraft();
      if (draft) getKeepDraft()(draft);
    },
    [aui, messageId, getDraft, getKeepDraft],
  );
}

const LASTING_STEPS: ReadonlySet<string> = new Set(["run_launched", "file_published"]);

/** A call that did something, or may have: no lookup, by the server's stamp or presented as a read. */
function acted(item: TranscriptItem): boolean {
  if (item.kind !== "tool" || item.question || item.lookup || item.state === "error") return false;
  const method = presentationMethod(item.presentation);
  return method !== "GET" && method !== "HEAD";
}

/**
 * Whether something was done from the message `turnId` on: a tool acted, an agent was launched, a
 * file was published. A lookup, a refused call and a question did nothing.
 */
export function didSomethingSince(messages: readonly ChatThreadMessage[], turnId: string): boolean {
  const from = messages.findIndex((message) => message.turnId === turnId);
  if (from === -1) return false;
  return messages
    .slice(from)
    .some(
      (message) =>
        message.role === "assistant" &&
        (replyItems(message).some(acted) ||
          message.entries.some((entry) => entry.kind === "step" && LASTING_STEPS.has(entry.type))),
    );
}
