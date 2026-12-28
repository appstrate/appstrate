// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's tool calls, for the context panel, in order: pure, like `conversationStats`. It
 * reads the thread's messages (`chat-thread.ts`), the open chat's (`live-conversation.ts`) with the
 * turn in flight, or a stored transcript's. Two notions of lookup live here, on purpose: the thread
 * counts the calls the server stamped a lookup when they were made (`activityFacts`), so its lines
 * never move when a result arrives; the panel's count ({@link isPanelLookup}) also takes the reads
 * presented once their result landed.
 */

import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import { presentationMethod } from "@appstrate/ui/transcript/tool-presentation";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import { callPhase, callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import type {
  AssistantThreadMessage,
  ChatThreadMessage,
  UserThreadMessage,
} from "./chat-thread.ts";
import { userEntryTitleText } from "@appstrate/shared-types/chat/message-text";

export interface ConversationToolCall {
  item: ToolCallItem;
  /** The run that made it: the message of the wire it belongs to. */
  runId: string | null;
  /** 1-based: the conversation's assistant turn the call belongs to. */
  turn: number;
  /** `running` only while the call's turn runs: a call left without an outcome after it failed. */
  status: ToolPhase;
  /** A lookup by the panel's count ({@link isPanelLookup}), kept apart from the actions. False once it failed. */
  lookup: boolean;
  /** The space the call acted in, stamped on it by the chat. */
  spaceId?: string;
}

interface ConversationTurn {
  /** 1-based, as its calls' `turn`. */
  number: number;
  /** The start of the user's message it answers, on one line; empty when none started it. */
  asked: string;
  calls: ConversationToolCall[];
}

export interface ConversationTools {
  /** In conversation order. */
  calls: ConversationToolCall[];
  /** Every turn, in conversation order, the ones without a call too. */
  turns: ConversationTurn[];
}

/** More than a heading's line shows. */
const ASKED_MAX_LENGTH = 200;

function askedText({ parts }: UserThreadMessage): string {
  const text =
    userEntryTitleText([...parts]) || parts.find((part) => part.type === "file")?.name || "";
  return text.slice(0, ASKED_MAX_LENGTH).replace(/\s+/g, " ").trim();
}

/** The panel's lookup, unless it failed: a stamped call, or one presented as a read once its result landed. */
export function isPanelLookup(
  stamped: boolean,
  presentation: ToolPresentation | undefined,
  status: ToolPhase,
): boolean {
  if (status === "error") return false;
  if (stamped) return true;
  const method = presentationMethod(presentation);
  return method === "GET" || method === "HEAD";
}

/** A reply settles once: its calls are derived once per state. */
const byMessage = new WeakMap<
  AssistantThreadMessage,
  { turn: number; turnRuns: boolean; calls: ConversationToolCall[] }
>();

const byMessages = new WeakMap<
  readonly ChatThreadMessage[],
  { running: boolean; tools: ConversationTools }
>();

function toolCall(runId: string | null, turn: number, item: ToolCallItem): ConversationToolCall {
  const status = callPhase(item);
  const spaceId = callSpaceOf(item);
  return {
    item,
    runId,
    turn,
    status,
    lookup: isPanelLookup(item.lookup, item.presentation, status),
    ...(spaceId ? { spaceId } : {}),
  };
}

/** The calls of `message`'s assistant entries, each with its response (a lone response is none). */
function messageCalls(
  message: AssistantThreadMessage,
  turn: number,
  turnRuns: boolean,
): ConversationToolCall[] {
  const cached = byMessage.get(message);
  if (cached && cached.turn === turn && cached.turnRuns === turnRuns) return cached.calls;
  const calls = transcriptItems(message.entries, [], { running: turnRuns }).flatMap((item) =>
    item.kind === "tool" && !item.question && item.entryId !== item.responseEntryId
      ? [toolCall(message.turnId, turn, item)]
      : [],
  );
  byMessage.set(message, { turn, turnRuns, calls });
  return calls;
}

/** The calls of `messages`, in order. `running`: the last message is the turn in flight. */
export function conversationTools(
  messages: readonly ChatThreadMessage[],
  { running = false }: { running?: boolean } = {},
): ConversationTools {
  const cached = byMessages.get(messages);
  if (cached && cached.running === running) return cached.tools;
  const turns: ConversationTurn[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    const number = turns.length + 1;
    const before = messages[index - 1];
    turns.push({
      number,
      asked: before?.role === "user" ? askedText(before) : "",
      calls: messageCalls(message, number, running && index === messages.length - 1),
    });
  }
  const tools = { calls: turns.flatMap(({ calls }) => calls), turns };
  byMessages.set(messages, { running, tools });
  return tools;
}
