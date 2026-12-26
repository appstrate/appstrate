// SPDX-License-Identifier: Apache-2.0

/**
 * The application's results of the calls a run handed over to it: those of its own tools and, when the
 * run asked a question, the call that asks it, whose result is the reply.
 */

import { toPgSafe } from "@appstrate/db/pg-safe";
import { COMPLETED_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  QUESTION_REPLY_FORMS,
  readQuestionReply,
  type QuestionReply,
} from "@appstrate/core/question";
import {
  fitTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { RunStatus } from "@appstrate/core/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { invalidRequest } from "../lib/errors.ts";
import type { OrgScope } from "../lib/scope.ts";
import { continuedTurn, type RunContinuation } from "./run-continuation.ts";
import { checkReply, openQuestion } from "./run-question.ts";
import { listLastCalls } from "./state/transcript.ts";

export interface ClientToolResult {
  callId: string;
  output: string;
}

/** A call only the application can answer, as the model made it. */
export interface PendingCall {
  id: string;
  name: string;
  arguments: unknown;
}

type ToolCallPart = Extract<
  Extract<TranscriptEntryBody, { role: "assistant" }>["parts"][number],
  { type: "tool_call" }
>;

/** The refusals read as OpenAI's own: its clients meet them on `input`. */
const refused = (detail: string) => invalidRequest(detail, "input");
const noSuchCall = (callId: string) =>
  refused(`No tool call found for function call output with call_id ${callId}.`);

/** The calls of `lastCalls` that `counts` and nothing answers, by id. */
function pendingCalls(
  lastCalls: readonly TranscriptEntryBody[],
  counts: (call: ToolCallPart) => boolean | undefined,
): Map<string, PendingCall> {
  const pending = new Map<string, PendingCall>();
  for (const entry of lastCalls) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type === "tool_call" && counts(part)) pending.set(part.id, part);
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) pending.delete(part.id);
    }
  }
  return pending;
}

/**
 * `results` as the entries the next run opens on, in the order of the calls: every pending call of
 * `lastCalls` has exactly one, or the launch is refused.
 */
export function answerPendingCalls(
  lastCalls: readonly TranscriptEntryBody[],
  results: readonly ClientToolResult[],
): TranscriptEntryBody[] {
  const pending = pendingCalls(lastCalls, ({ client }) => client);
  const outputs = new Map<string, string>();
  for (const { callId, output } of results) {
    if (!pending.has(callId) || outputs.has(callId)) {
      throw noSuchCall(callId);
    }
    outputs.set(callId, output);
  }
  return [...pending.values()].map(({ id, name }) => {
    const output = outputs.get(id);
    if (output === undefined) throw refused(`No tool output found for function call ${id}.`);
    const entry = toPgSafe<TranscriptEntryBody>({
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id,
          name,
          response: { content: [{ type: "text", text: output }] },
          is_error: false,
        },
      ],
    });
    // The store would cut it: the model would read less than the application sent.
    if (fitTranscriptEntry(entry).partBudgetBytes !== undefined) {
      throw refused(
        `The output of function call ${id} is too large: ${TRANSCRIPT_ENTRY_BYTE_LIMIT / 1024} KiB at most, as JSON.`,
      );
    }
    return entry;
  });
}

/**
 * Only a run that ended on its last message handed its calls over, a question to the person beside
 * them or not: any other owes no result, and takes none.
 */
const lastCallsOf = async (scope: OrgScope, runId: string, status: RunStatus) =>
  COMPLETED_RUN_STATUSES.has(status) ? listLastCalls(scope, runId) : [];

/** The calls `run` handed over, the one that asks a question among them, in order, as stored: whole. */
export async function handedOverCalls(
  scope: OrgScope,
  run: Pick<EnrichedRun, "id" | "status" | "client_tools">,
): Promise<PendingCall[]> {
  if (!run.client_tools?.length && run.status !== "input_required") return [];
  const lastCalls = await lastCallsOf(scope, run.id, run.status);
  return [...pendingCalls(lastCalls, ({ client, question }) => client || question).values()];
}

/**
 * What a launch that continues `continuation`, if any, opens on: {@link answerPendingCalls}, and the
 * reply to the question asked beside them when `results` hold one. Without it, a message answers.
 */
export async function openingResults(
  scope: OrgScope,
  continuation: RunContinuation | undefined,
  results: readonly ClientToolResult[],
): Promise<{ entries: TranscriptEntryBody[]; answer?: QuestionReply }> {
  const previous = continuation && continuedTurn(continuation);
  const lastCalls = previous ? await lastCallsOf(scope, previous.runId, previous.status) : [];
  const question = openQuestion(lastCalls);
  const [given, ...again] = results.filter(({ callId }) => callId === question?.callId);
  if (again.length > 0) throw noSuchCall(again[0]!.callId);
  const entries = answerPendingCalls(
    lastCalls,
    results.filter((result) => result !== given),
  );
  if (!question || !given) return { entries };
  const answer = readQuestionReply(given.output);
  if (!answer) {
    throw refused(
      `The output of function call ${given.callId} is not a reply: ${QUESTION_REPLY_FORMS}.`,
    );
  }
  checkReply(question.questions, answer, "input");
  return { entries, answer };
}
