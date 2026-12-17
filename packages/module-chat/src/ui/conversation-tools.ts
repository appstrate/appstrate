// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's tool calls, for the context panel, in order: pure, like `conversationStats`. It
 * reads the thread's messages (`chat-thread.ts`), the open chat's (`live-conversation.ts`) with the
 * turn in flight, or a stored transcript's. Two notions of lookup live here, on purpose: the thread
 * folds the calls the server stamped a lookup when they were made ({@link activityGroupOf}), so its
 * lines never move when a result arrives; the panel's count ({@link isPanelLookup}) also takes the
 * reads presented once their result landed.
 */

import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import {
  deriveToolPhase,
  extractErrorMessage,
  outcomePayloadOf,
  unwrapToolResult,
} from "./tool-result.ts";
import { callRecordOf, presentationMethod, responseOutcome } from "./tool-presentation.ts";
import { outcomeSpaceOf } from "./conversation-scope.ts";
import { extractRunId } from "./run-events.ts";
import type { ChatTranslate } from "./runtime-context.ts";
import type {
  AssistantThreadMessage,
  ChatThreadMessage,
  ToolCallPart,
  ToolResponsePart,
} from "./chat-thread.ts";

/** `running` only while the call's turn runs: a call left without an outcome after it failed. */
export type ConversationToolStatus = "running" | "success" | "error";

export interface ConversationToolCall {
  toolCallId: string;
  /** The assistant message holding the call. */
  messageId: string;
  /** 1-based: the conversation's assistant turn the call belongs to. */
  turn: number;
  toolName: string;
  input: unknown;
  /** The unwrapped result, absent when the call failed without one. */
  output: unknown;
  /** How the platform presented the call (its response's `presentation`), for `showCall`. */
  presentation?: ToolPresentation;
  status: ConversationToolStatus;
  /** What a failed call says, from its error text or its failure payload. */
  error?: string;
  /** How long the tool ran, as the engine measured it. Absent while it runs. */
  durationMs?: number;
  /** A lookup by the panel's count ({@link isPanelLookup}), kept apart from the actions. False once it failed. */
  lookup: boolean;
  /** The space the call acted in, stamped on it by the chat. */
  spaceId?: string;
  /** The run the call launched, read off its result (`extractRunId`). */
  runId?: string;
}

export interface ConversationTools {
  /** In conversation order. */
  calls: ConversationToolCall[];
}

export interface GroupablePart {
  readonly type: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  /** A tool call's transcript parts (`chat-thread.ts`). */
  readonly artifact?: unknown;
  readonly status?: { readonly type: string } | undefined;
  readonly result?: unknown;
  readonly isError?: boolean | undefined;
}

/**
 * Tools whose call is a line of its own in the thread, never a step of an activity group: the
 * line is the call's whole display (a run's progress).
 */
const STANDALONE_TOOLS: ReadonlySet<string> = new Set(["run_and_wait"]);

/**
 * The thread's group path of an assistant part (`groupBy`, drawn by `activity-group.tsx`):
 * reasoning and tool calls that follow one another are one activity, which a text part ends. A
 * call joins on its tool's name, known from its first chunk, so no step moves once drawn.
 */
export function activityGroupOf(
  part: GroupablePart,
): readonly ("group-activity" | "group-reasoning")[] | null {
  if (part.type === "reasoning") return ["group-activity", "group-reasoning"];
  if (part.type === "tool-call" && !STANDALONE_TOOLS.has(part.toolName ?? "")) {
    return ["group-activity"];
  }
  return null;
}

/** The tool calls among `parts` at `indices`: the steps an activity group counts. */
export function callsAt<P extends GroupablePart>(
  parts: readonly P[],
  indices: readonly number[],
): P[] {
  return indices.flatMap((i) => {
    const part = parts[i];
    return part?.type === "tool-call" && part.toolCallId ? [part] : [];
  });
}

/**
 * Tool calls counted as the thread's group header and the context panel's turn heading say them:
 * « 3 consultations · 1 action », a zero part left out.
 */
export function activityCounts(
  t: ChatTranslate,
  { lookups, actions }: { lookups: number; actions: number },
): string {
  return [
    lookups > 0 ? t("tool.reads.done", { count: lookups }) : null,
    actions > 0 ? t("tool.actions.done", { count: actions }) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/** The server stamped the part's call a lookup: counted as a consultation, the others as actions. */
export function isStampedLookup(part: GroupablePart): boolean {
  return callRecordOf(part)?.call.lookup === true;
}

/** The message ends in an activity group, whose header then carries the turn's status region. */
export function endsInActivity(parts: readonly GroupablePart[]): boolean {
  const last = parts[parts.length - 1];
  return last !== undefined && activityGroupOf(last) !== null;
}

/**
 * The message ends on a standalone call still in progress (a run's line, outside any group): that
 * line's header, not the loading line, carries the turn's status region.
 */
export function endsInRunningStandaloneCall(parts: readonly GroupablePart[]): boolean {
  const last = parts[parts.length - 1];
  return (
    last?.type === "tool-call" &&
    STANDALONE_TOOLS.has(last.toolName ?? "") &&
    deriveToolPhase(last) === "running"
  );
}

/**
 * The run line of call `toolCallId` carries the turn's status region (the spark), instead of the
 * loading line (`endsInRunningStandaloneCall`): its message runs and the call is the message's last
 * part. A standalone call is never inside an activity group, so no group's header competes.
 */
export function runLineHoldsTurnStatus(
  parts: readonly GroupablePart[],
  toolCallId: string | undefined,
  { messageRunning }: { messageRunning: boolean },
): boolean {
  return (
    messageRunning &&
    toolCallId !== undefined &&
    endsInRunningStandaloneCall(parts) &&
    parts[parts.length - 1]?.toolCallId === toolCallId
  );
}

/** The panel's lookup, unless it failed: a stamped call, or one presented as a read once its result landed. */
export function isPanelLookup(
  stamped: boolean,
  presentation: ToolPresentation | undefined,
  status: ConversationToolStatus,
): boolean {
  if (status === "error") return false;
  if (stamped) return true;
  const method = presentationMethod(presentation);
  return method === "GET" || method === "HEAD";
}

function statusOf(
  response: ToolResponsePart | undefined,
  turnRuns: boolean,
): ConversationToolStatus {
  // No outcome yet: running while its turn runs, cut short in a turn that ended.
  if (!response) return turnRuns ? "running" : "error";
  if (response.is_error) return "error";
  return deriveToolPhase({ status: { type: "complete" }, result: response.response }) === "error"
    ? "error"
    : "success";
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

function toolCall(
  message: AssistantThreadMessage,
  turn: number,
  turnRuns: boolean,
  call: ToolCallPart,
  response: ToolResponsePart | undefined,
): ConversationToolCall {
  const status = statusOf(response, turnRuns);
  const outcome = responseOutcome(response);
  const result = response && !response.is_error ? response.response : undefined;
  const error =
    status !== "error"
      ? undefined
      : extractErrorMessage(response?.is_error ? response.response : outcomePayloadOf(result));
  const presentation = outcome?.presentation ?? call.presentation;
  const spaceId = outcomeSpaceOf(outcome);
  const runId = response?.run_id ?? (result !== undefined ? extractRunId(result) : undefined);
  return {
    toolCallId: call.id,
    messageId: message.id,
    turn,
    toolName: call.name,
    input: call.arguments,
    output: result !== undefined ? unwrapToolResult(result) : undefined,
    ...(presentation ? { presentation } : {}),
    status,
    ...(error ? { error } : {}),
    ...(outcome?.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
    lookup: isPanelLookup(call.lookup === true, presentation, status),
    ...(spaceId ? { spaceId } : {}),
    ...(runId ? { runId } : {}),
  };
}

function messageCalls(
  message: AssistantThreadMessage,
  turn: number,
  turnRuns: boolean,
): ConversationToolCall[] {
  const cached = byMessage.get(message);
  if (cached && cached.turn === turn && cached.turnRuns === turnRuns) return cached.calls;
  const responses = new Map<string, ToolResponsePart>();
  for (const entry of message.entries) {
    if (entry.kind === "message" && entry.role === "tool") {
      for (const part of entry.parts) responses.set(part.id, part);
    }
  }
  const calls: ConversationToolCall[] = [];
  for (const entry of message.entries) {
    if (entry.kind !== "message" || entry.role !== "assistant") continue;
    for (const part of entry.parts) {
      if (part.type !== "tool_call") continue;
      calls.push(toolCall(message, turn, turnRuns, part, responses.get(part.id)));
    }
  }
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
  const calls: ConversationToolCall[] = [];
  let turn = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    turn += 1;
    calls.push(...messageCalls(message, turn, running && index === messages.length - 1));
  }
  const tools = { calls };
  byMessages.set(messages, { running, tools });
  return tools;
}
