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
 */

import { getExternalStoreMessages, type ThreadMessageLike } from "@assistant-ui/react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { parseTurnEnd, turnFailed, type ChatTurnEnd } from "./turn-end.ts";

type MessageEntry = Extract<PublicTranscriptEntry, { kind: "message" }>;
type UserEntry = Extract<MessageEntry, { role: "user" }>;
type AssistantEntry = Extract<MessageEntry, { role: "assistant" }>;
type ToolEntry = Extract<MessageEntry, { role: "tool" }>;
type StepEntry = Extract<PublicTranscriptEntry, { kind: "step" }>;

export type UserPart = UserEntry["parts"][number];
export type ToolCallPart = Extract<AssistantEntry["parts"][number], { type: "tool_call" }>;
export type ToolResponsePart = ToolEntry["parts"][number];

/** What the thread holds of one tool call: the call, and its response once it landed. */
export interface CallRecord {
  call: ToolCallPart;
  response?: ToolResponsePart;
}

/** The transcript parts behind a thread's tool-call part (its `artifact`). */
export function callRecordOf(part: object | undefined): CallRecord | undefined {
  const artifact = part && "artifact" in part ? part.artifact : undefined;
  return artifact && typeof artifact === "object" && "call" in artifact
    ? (artifact as CallRecord)
    : undefined;
}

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
        id: `reply:${turn.localId}`,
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

/** How the turn behind `message` ended; `null` while it runs, or for a user message. */
export function turnEndOf(message: unknown): ChatTurnEnd | null {
  const source = chatSourceOf(message);
  return source?.role === "assistant" ? source.end : null;
}

// ─── assistant-ui messages ──────────────────────────────────────────────────

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type LikeAttachment = NonNullable<ThreadMessageLike["attachments"]>[number];

/** The step kinds a reply draws as a notice; the others are the turn's own bookkeeping. */
export type NoticeKind = "compaction" | "deadline" | "reprompt" | "warning" | "error" | "cancelled";

/** A notice part's `data` (`{ type: "data", name: "notice" }` once converted). */
export interface NoticeData {
  kind: NoticeKind;
  /** The text the step itself carries: a deadline's, which the platform writes in French. */
  text?: string;
  /** A recovered failure's category. */
  category?: string;
}

const NOTICE_PART_TYPE = "data-notice";
export const NOTICE_PART_NAME = NOTICE_PART_TYPE.slice("data-".length);

function noticeOf(step: StepEntry, end: ChatTurnEnd | null): NoticeData | null {
  switch (step.type) {
    case "compaction":
    case "reprompt":
    case "warning":
      return { kind: step.type };
    case "deadline": {
      const text = step.data.message;
      return { kind: "deadline", ...(typeof text === "string" && text ? { text } : {}) };
    }
    case "error": {
      // The turn's own failure is the message's error; only a failure it got past is a notice.
      if (turnFailed(end)) return null;
      const category = step.data.error_category;
      return { kind: "error", ...(typeof category === "string" ? { category } : {}) };
    }
    case "turn_end":
      return end?.finishReason === "cancelled" ? { kind: "cancelled" } : null;
    default:
      return null;
  }
}

function toolCallPart(record: CallRecord): LikePart {
  const { call, response } = record;
  const args = asRecordOrNull(call.arguments);
  return {
    type: "tool-call",
    toolCallId: call.id,
    toolName: call.name,
    ...(args ? { args: args as never } : { argsText: JSON.stringify(call.arguments ?? {}) }),
    ...(response ? { result: response.response, isError: response.is_error } : {}),
    artifact: record,
  };
}

function liveParts(message: LiveTranscriptMessage): LikePart[] {
  return [...message.parts]
    .sort((a, b) => a.index - b.index)
    .flatMap((part): LikePart[] => {
      switch (part.type) {
        case "text":
          return [{ type: "text", text: part.content }];
        case "reasoning":
          return [{ type: "reasoning", text: part.content }];
        case "tool_call":
          // The arguments are still being written: assistant-ui reads what it can of the text.
          return part.id && part.name
            ? [
                {
                  type: "tool-call",
                  toolCallId: part.id,
                  toolName: part.name,
                  argsText: part.content,
                },
              ]
            : [];
      }
    });
}

function assistantContent(message: AssistantThreadMessage): LikePart[] {
  const responses = new Map<string, ToolResponsePart>();
  for (const entry of message.entries) {
    if (entry.kind === "message" && entry.role === "tool") {
      for (const part of entry.parts) responses.set(part.id, part);
    }
  }
  const content: LikePart[] = [];
  for (const entry of message.entries) {
    if (entry.kind === "step") {
      const notice = noticeOf(entry, message.end);
      if (notice) content.push({ type: NOTICE_PART_TYPE, data: notice });
      continue;
    }
    if (entry.role !== "assistant") continue;
    for (const part of entry.parts) {
      switch (part.type) {
        case "text":
          content.push({ type: "text", text: part.content });
          break;
        case "reasoning":
          content.push({
            type: "reasoning",
            text: part.content,
            ...(part.redacted ? { unstable_redacted: true } : {}),
          });
          break;
        case "tool_call": {
          const response = responses.get(part.id);
          content.push(toolCallPart(response ? { call: part, response } : { call: part }));
          break;
        }
      }
    }
  }
  for (const live of message.live) content.push(...liveParts(live));
  return content;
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
