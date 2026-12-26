// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's transcript as the thread draws it: its entries grouped into user messages and
 * the replies that answer them ({@link createChatThread}), and each of those as an assistant-ui
 * message ({@link convertChatMessage}, the external store's `convertMessage`). Pure, no React.
 *
 * A reply is every entry between a user message and the `turn_end` step that closes its turn:
 * the assistant messages, the tool responses, the steps. Entries with no user message before
 * them since the last `turn_end` (a run's notice) are a reply of their own. A message the model
 * is still writing joins the reply left open.
 *
 * A reply is drawn by the shared transcript renderer, off its items ({@link replyItems}); its
 * assistant-ui content holds one part per item, in the same order, so a text item, or an agent's
 * answer shown as it is, renders through assistant-ui's part at the same index (markdown, copy).
 */

import { getExternalStoreMessages, type ThreadMessageLike } from "@assistant-ui/react";
import { RUNS_ENDED_REASON, type PublicTranscriptEntry } from "@appstrate/core/transcript";
import { AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";
import {
  transcriptItems,
  type StepEntry,
  type TranscriptItem,
  type UserPart,
} from "@appstrate/ui/transcript/rows";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { shownAnswerOf } from "./run-events.ts";
import { parseTurnEnd, turnFailed, type ChatTurnEnd } from "./turn-end.ts";

export interface UserThreadMessage {
  id: string;
  role: "user";
  parts: readonly UserPart[];
}

export interface AssistantThreadMessage {
  id: string;
  role: "assistant";
  /** The reply's assistant messages, tool responses and steps, in order. */
  entries: readonly PublicTranscriptEntry[];
  /** What the model is writing now. */
  live: readonly LiveTranscriptMessage[];
  /** How the turn ended; `null` while it runs, or for a reply no turn closed. */
  end: ChatTurnEnd | null;
  /** The reply is still being written. */
  running: boolean;
  /** The send was refused before any turn started: the error it was refused with. */
  refusal?: unknown;
}

export type ChatThreadMessage = UserThreadMessage | AssistantThreadMessage;

/** A message sent from this page: shown until its stored entry arrives. */
export interface PendingTurn {
  localId: string;
  parts: readonly UserPart[];
  /** The stored user entry, once the send was accepted. */
  userEntryId: string | null;
  /** The send was refused: the error it was refused with. */
  refusal?: unknown;
}

export interface ChatThreadInput {
  entries: readonly PublicTranscriptEntry[];
  live: readonly LiveTranscriptMessage[];
  pending: readonly PendingTurn[];
  /** The conversation's turn is running: its reply, the last one, is still being written. */
  running: boolean;
}

const REFUSED_REPLY_PREFIX = "reply:";

/** The id of the reply that carries the refusal of the pending turn `localId`. */
function refusedReplyId(localId: string): string {
  return `${REFUSED_REPLY_PREFIX}${localId}`;
}

function isTurnEnd(entry: PublicTranscriptEntry): entry is StepEntry {
  return entry.kind === "step" && entry.type === "turn_end";
}

function sameMessage(a: ChatThreadMessage, b: ChatThreadMessage): boolean {
  if (a.id !== b.id || a.role !== b.role) return false;
  if (a.role === "user" || b.role === "user") {
    return a.role === "user" && b.role === "user" && a.parts === b.parts;
  }
  return (
    a.entries.length === b.entries.length &&
    a.entries.every((entry, i) => entry === b.entries[i]) &&
    a.live.length === b.live.length &&
    a.live.every((message, i) => message === b.live[i]) &&
    (a.end === null) === (b.end === null) &&
    a.running === b.running &&
    a.refusal === b.refusal
  );
}

function groupEntries(input: ChatThreadInput): ChatThreadMessage[] {
  const messages: ChatThreadMessage[] = [];
  let reply: { id: string; entries: PublicTranscriptEntry[]; end: ChatTurnEnd | null } | null =
    null;
  let previous = "start";
  const closeReply = () => {
    if (!reply) return;
    messages.push({ ...reply, role: "assistant", live: [], running: false });
    reply = null;
  };
  for (const entry of input.entries) {
    if (entry.kind === "message" && entry.role === "user") {
      closeReply();
      messages.push({ id: entry.id, role: "user", parts: entry.parts });
    } else {
      reply ??= { id: `reply:${previous}`, entries: [], end: null };
      reply.entries.push(entry);
      if (isTurnEnd(entry)) {
        reply.end = parseTurnEnd(entry.data);
        closeReply();
      }
    }
    previous = entry.id;
  }
  closeReply();

  const stored = new Set(input.entries.map((entry) => entry.id));
  for (const turn of input.pending) {
    if (turn.userEntryId !== null && stored.has(turn.userEntryId)) continue;
    messages.push({ id: turn.localId, role: "user", parts: turn.parts });
    if (turn.refusal !== undefined) {
      messages.push({
        id: refusedReplyId(turn.localId),
        role: "assistant",
        entries: [],
        live: [],
        end: null,
        running: false,
        refusal: turn.refusal,
      });
    }
  }

  const last = messages[messages.length - 1];
  const open = last?.role === "assistant" && last.end === null && last.refusal === undefined;
  if (input.running || input.live.length > 0) {
    if (open) {
      messages[messages.length - 1] = { ...last, live: input.live, running: true };
    } else if (last?.role !== "assistant" || last.end !== null) {
      // The reply has nothing stored yet: drawn empty, under the id its first entry keeps.
      const after =
        last?.role === "user" ? last.id : (input.entries[input.entries.length - 1]?.id ?? "start");
      messages.push({
        id: `reply:${after}`,
        role: "assistant",
        entries: [],
        live: input.live,
        end: null,
        running: true,
      });
    }
  }
  return messages;
}

/**
 * The thread's messages over successive inputs. A message equal to the one built before is
 * returned as that same object: assistant-ui converts each message once per identity, and a
 * reply that settled long ago must not be converted again on every streamed piece.
 */
export function createChatThread(): (input: ChatThreadInput) => readonly ChatThreadMessage[] {
  let previous = new Map<string, ChatThreadMessage>();
  return (input) => {
    const built = groupEntries(input);
    const next = new Map<string, ChatThreadMessage>();
    const messages = built.map((message) => {
      const held = previous.get(message.id);
      const kept = held && sameMessage(held, message) ? held : message;
      next.set(kept.id, kept);
      return kept;
    });
    previous = next;
    return messages;
  };
}

/**
 * The thread message behind an assistant-ui message (`getExternalStoreMessages`), or `message`
 * itself when it already is one; `null` for anything else.
 */
export function chatSourceOf(message: unknown): ChatThreadMessage | null {
  const record = asRecordOrNull(message);
  if (!record) return null;
  // An assistant-ui message has `parts` of its own: its store message first.
  const [source] = getExternalStoreMessages<ChatThreadMessage>(message as never);
  if (source) return source;
  return "entries" in record || "parts" in record ? (record as unknown as ChatThreadMessage) : null;
}

/**
 * The `localId` of the pending turn whose refusal `message` carries (a send the server refused),
 * or `null` for any other message, a failed accepted turn included.
 */
export function refusedTurnIdOf(message: unknown): string | null {
  const source = chatSourceOf(message);
  if (source?.role !== "assistant" || source.refusal === undefined) return null;
  return source.id.startsWith(REFUSED_REPLY_PREFIX)
    ? source.id.slice(REFUSED_REPLY_PREFIX.length)
    : null;
}

/** How the turn behind `message` ended; `null` while it runs, or for a user message. */
export function turnEndOf(message: unknown): ChatTurnEnd | null {
  const source = chatSourceOf(message);
  return source?.role === "assistant" ? source.end : null;
}

/** Whether ended runs started the turn behind `message` (`chat-messages/wake.ts` of the API), not the user message above. */
export function startedByRuns(message: unknown): boolean {
  const source = chatSourceOf(message);
  return (
    source?.role === "assistant" &&
    source.entries.some(
      (entry) =>
        entry.kind === "step" &&
        entry.type === "reprompt" &&
        asRecordOrNull(entry.data)?.reason === RUNS_ENDED_REASON,
    )
  );
}

// ─── assistant-ui messages ──────────────────────────────────────────────────

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type LikeAttachment = NonNullable<ThreadMessageLike["attachments"]>[number];

/**
 * The steps a reply does not draw: the turn's own failure, which is the message's error
 * (`MessageError`), and a warning of level info, which says of the run replied to what somebody
 * chose for it: its page tells it.
 */
function leftOut(entry: PublicTranscriptEntry, end: ChatTurnEnd | null): boolean {
  if (entry.kind !== "step") return false;
  return (
    (entry.type === "error" && turnFailed(end)) ||
    (entry.type === "warning" && entry.level === "info")
  );
}

const itemsOfReply = new WeakMap<AssistantThreadMessage, readonly TranscriptItem[]>();

/**
 * What the reply draws, in order: the shared renderer's items over its entries and what the model
 * is writing. Built once per message: the thread keeps a settled reply's identity.
 */
export function replyItems(message: AssistantThreadMessage): readonly TranscriptItem[] {
  let items = itemsOfReply.get(message);
  if (!items) {
    const entries = message.entries.filter((entry) => !leftOut(entry, message.end));
    items = transcriptItems(entries, message.live, { running: message.running });
    itemsOfReply.set(message, items);
  }
  return items;
}

/** What the item gives to read: the model's text, or an agent's answer shown as it is. */
function itemText(item: TranscriptItem): string | null {
  if (item.kind === "tool") return shownAnswerOf(item.response?.response);
  if (item.kind !== "message") return null;
  const text = item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");
  return text.trim() ? text : null;
}

/**
 * One assistant-ui part per item: a text's for a text (what renders it and what copy reads), a
 * placeholder for the rest, and for a blank text, which assistant-ui would drop and so shift
 * every index after it.
 */
function itemPart(item: TranscriptItem): LikePart {
  const text = itemText(item);
  return text === null ? { type: "data-item", data: { id: item.id } } : { type: "text", text };
}

/** Whether agents alone speak in the reply behind `message`: the model wrote no text beside their answers. */
export function agentsAloneAnswer(message: unknown): boolean {
  const source = chatSourceOf(message);
  if (source?.role !== "assistant") return false;
  const said = replyItems(source).filter((item) => itemText(item) !== null);
  return said.length > 0 && said.every((item) => item.kind === "tool");
}

function assistantContent(message: AssistantThreadMessage): LikePart[] {
  return replyItems(message).map(itemPart);
}

function assistantStatus(message: AssistantThreadMessage): ThreadMessageLike["status"] {
  if (message.refusal !== undefined) {
    return { type: "incomplete", reason: "error", error: message.refusal as never };
  }
  if (message.running) return { type: "running" };
  if (message.end?.finishReason === "cancelled") return { type: "incomplete", reason: "cancelled" };
  if (turnFailed(message.end)) return { type: "incomplete", reason: "error" };
  return { type: "complete", reason: "stop" };
}

function attachmentOf(part: Extract<UserPart, { type: "file" }>, id: string): LikeAttachment {
  // The file's space rides on its content part, which assistant-ui keeps whole (`run-events.ts`).
  const content = {
    type: "file" as const,
    data: part.uri,
    mimeType: part.mime_type,
    ...(part.name ? { filename: part.name } : {}),
    ...(part.spaceId ? { spaceId: part.spaceId } : {}),
  };
  return {
    id,
    type: part.mime_type.startsWith("image/") ? "image" : "file",
    name: part.name ?? part.uri,
    contentType: part.mime_type,
    status: { type: "complete" },
    content: [content],
  };
}

function userMessage(message: UserThreadMessage): ThreadMessageLike {
  const content: LikePart[] = [];
  const attachments: LikeAttachment[] = [];
  for (const [index, part] of message.parts.entries()) {
    switch (part.type) {
      case "text":
        content.push({ type: "text", text: part.content });
        break;
      case "agent_launch":
        content.push({
          type: AGENT_PROMPT_PART_TYPE,
          data: { name: part.name, title: part.title },
        });
        break;
      case "file":
        attachments.push(attachmentOf(part, `${message.id}:${index}`));
        break;
      // The resume a connect card sent is read off the source message (`resume-metadata.ts`).
      case "integration_resumed":
        break;
    }
  }
  return {
    id: message.id,
    role: "user",
    content,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/** The external store's `convertMessage`. */
export function convertChatMessage(message: ChatThreadMessage): ThreadMessageLike {
  if (message.role === "user") return userMessage(message);
  return {
    id: message.id,
    role: "assistant",
    content: assistantContent(message),
    status: assistantStatus(message),
  };
}
