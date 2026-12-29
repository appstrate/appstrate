// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation as the chat holds it, for tests: transcript entries built by kind, the thread
 * messages they group into (`chat-thread.ts`), and an assistant-ui runtime over those messages,
 * as the chat mounts it.
 */

import type * as React from "react";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { AskedQuestion, QuestionOutcome } from "@appstrate/core/question";
import {
  convertChatMessage,
  createChatThread,
  type ChatThreadInput,
  type ChatThreadMessage,
} from "../src/ui/chat-thread.ts";

type Entry = PublicTranscriptEntry;
type MessageEntry<R extends string> = Extract<Entry, { kind: "message"; role: R }>;
export type UserPartFixture = MessageEntry<"user">["parts"][number];
export type AssistantPartFixture = MessageEntry<"assistant">["parts"][number];
export type ToolResponseFixture = MessageEntry<"tool">["parts"][number];

export function userEntry(id: string, parts: UserPartFixture[] | string): Entry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: typeof parts === "string" ? [{ type: "text", content: parts }] : parts,
  };
}

export function assistantEntry(
  id: string,
  parts: AssistantPartFixture[] | string,
  extra: Partial<Omit<MessageEntry<"assistant">, "id" | "kind" | "role" | "parts">> = {},
): Entry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: typeof parts === "string" ? [{ type: "text", content: parts }] : parts,
    ...extra,
  };
}

export function toolCallPart(
  id: string,
  name: string,
  args: unknown = {},
  extra: {
    lookup?: true;
    presentation?: Extract<AssistantPartFixture, { type: "tool_call" }>["presentation"];
  } = {},
): AssistantPartFixture {
  return { type: "tool_call", id, name, arguments: args, ...extra };
}

export function toolResponsePart(
  id: string,
  response: unknown,
  extra: Partial<Omit<ToolResponseFixture, "type" | "id" | "response">> = {},
): ToolResponseFixture {
  return { type: "tool_call_response", id, response, is_error: false, ...extra };
}

/** A run's stored response: `answer` is the agent's own, which the platform showed the person. */
export function runResponse(
  run: { id: string; packageId?: string; status?: string; files?: unknown[] },
  answer: { text: string; shown: boolean },
) {
  const payload = {
    packageId: "@acme/digest",
    status: "success",
    ...run,
    done: true,
    result: { message: answer.text },
    warnings: [],
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(answer.shown ? { shownToUser: true } : {}),
  };
}

/** The stored response of a run that asks: the person, when `shown`. */
export function askingRunResponse(runId: string, questions: AskedQuestion[], shown = true) {
  const run = { id: runId, packageId: "@acme/digest", status: "input_required", done: true };
  return {
    content: [{ type: "text", text: JSON.stringify({ ...run, question: { questions } }) }],
    ...(shown ? { shownToUser: true } : {}),
  };
}

export function toolEntry(id: string, parts: ToolResponseFixture[]): Entry {
  return { id, turn_id: "trn_1", kind: "message", role: "tool", parts };
}

export function stepEntry(
  id: string,
  type: Extract<Entry, { kind: "step" }>["type"],
  data: Record<string, unknown> = {},
  level: Extract<Entry, { kind: "step" }>["level"] = "info",
): Entry {
  return { id, turn_id: "trn_1", kind: "step", type, level, data };
}

/** The `turn_end` step closing a reply; `data` is merged over a plain `stop`. */
export function turnEndEntry(id: string, data: Record<string, unknown> = {}): Entry {
  return stepEntry(id, "turn_end", { finish_reason: "stop", ...data });
}

/** The step naming the call the run ended on, which asks its question: `callId` of `entryId`. */
export function questionAskedEntry(id: string, entryId: string, callId: string): Entry {
  return stepEntry(id, "question_asked", { entry_id: entryId, tool_call_id: callId });
}

/** `entries` as those of the message `turnId`. */
export function inTurn(turnId: string, ...entries: Entry[]): Entry[] {
  return entries.map((entry) => ({ ...entry, turn_id: turnId }));
}

/** The assistant's question to the person, as the call `id`. */
export function questionPart(id: string, ...questions: AskedQuestion[]): AssistantPartFixture {
  const part = { type: "tool_call" as const, id, name: "ask_user", arguments: { questions } };
  return Object.assign(part, { question: true as const });
}

/** The entry that answers the question `callId`. */
export function answerEntry(id: string, callId: string, outcome: QuestionOutcome): Entry {
  const response = { content: [{ type: "text", text: "FOR THE MODEL" }], ...outcome };
  return toolEntry(id, [toolResponsePart(callId, response, { name: "ask_user" })]);
}

/** The thread messages `entries` group into, as the chat builds them. */
export function threadOf(
  entries: readonly Entry[],
  rest: Partial<Omit<ChatThreadInput, "entries">> = {},
): readonly ChatThreadMessage[] {
  return createChatThread()({ entries, live: [], pending: [], running: false, ...rest });
}

/** `children` inside an assistant-ui runtime over `messages`, as the chat mounts its thread. */
export function ThreadRuntime({
  messages,
  isRunning = false,
  children,
}: {
  messages: readonly ChatThreadMessage[];
  isRunning?: boolean;
  children: React.ReactNode;
}) {
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: convertChatMessage,
    isRunning,
    onNew: async () => {},
  });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
