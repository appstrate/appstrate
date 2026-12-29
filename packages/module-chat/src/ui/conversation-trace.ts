// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's replies with all that each recorded, for the Trace of its panel: pure, like
 * `conversationStats`. It reads the thread's messages (`chat-thread.ts`), the open chat's
 * (`live-conversation.ts`) with the reply being written, or a stored transcript's.
 */

import { userEntryTitleText } from "@appstrate/shared-types/chat/message-text";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { transcriptItems, type TranscriptItem } from "@appstrate/ui/transcript/rows";
import type {
  AssistantThreadMessage,
  ChatThreadMessage,
  UserThreadMessage,
} from "./chat-thread.ts";

export interface TracedReply {
  /** Its message's in the thread. */
  id: string;
  /** 1-based, among the conversation's replies. */
  number: number;
  /** The run that wrote it; `null` before its first entry. */
  runId: string | null;
  running: boolean;
  /** The start of the message it answers, on one line; empty when none started it. */
  asked: string;
  /** The message it answers, then every line of its own. */
  items: readonly TranscriptItem[];
  entries: readonly PublicTranscriptEntry[];
}

/** More than a heading's line shows. */
const ASKED_MAX_LENGTH = 200;

function askedText({ parts }: UserThreadMessage): string {
  const text =
    userEntryTitleText([...parts]) || parts.find((part) => part.type === "file")?.name || "";
  return text.slice(0, ASKED_MAX_LENGTH).replace(/\s+/g, " ").trim();
}

/** A settled message keeps its identity: its reply is derived once. */
const traced = new WeakMap<AssistantThreadMessage, TracedReply>();

function tracedReply(
  message: AssistantThreadMessage,
  asked: UserThreadMessage | null,
  number: number,
): TracedReply {
  const { id, turnId: runId, running, entries, live } = message;
  const held = traced.get(message);
  if (held?.number === number) return held;
  const items = transcriptItems(entries, live, { running });
  const reply: TracedReply = {
    id,
    number,
    runId,
    running,
    asked: asked ? askedText(asked) : "",
    items: asked
      ? [
          {
            kind: "message",
            id: asked.id,
            entryId: null,
            role: "user",
            parts: asked.parts,
            live: false,
            toAssistant: true,
          },
          ...items,
        ]
      : items,
    entries,
  };
  traced.set(message, reply);
  return reply;
}

/** The replies of `messages`, in order. A send the server refused started none. */
export function tracedReplies(messages: readonly ChatThreadMessage[]): TracedReply[] {
  const replies: TracedReply[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant" || message.refused) continue;
    const before = messages[index - 1];
    const asked = before?.role === "user" ? before : null;
    replies.push(tracedReply(message, asked, replies.length + 1));
  }
  return replies;
}
