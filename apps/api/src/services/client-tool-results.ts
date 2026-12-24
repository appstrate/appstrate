// SPDX-License-Identifier: Apache-2.0

/** The application's results of the client tool calls a run handed over to it. */

import { toPgSafe } from "@appstrate/db/pg-safe";
import {
  fitTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { invalidRequest } from "../lib/errors.ts";
import type { OrgScope } from "../lib/scope.ts";
import type { RunContinuation } from "./run-continuation.ts";
import { listLastCalls } from "./state/transcript.ts";

export interface ClientToolResult {
  callId: string;
  output: string;
}

/** The refusals read as OpenAI's own: its clients meet them on `input`. */
const refused = (detail: string) => invalidRequest(detail, "input");

/** The client calls of `lastCalls` that nothing answers: each id, with its tool. */
function pendingCalls(lastCalls: readonly TranscriptEntryBody[]): Map<string, string> {
  const pending = new Map<string, string>();
  for (const entry of lastCalls) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type === "tool_call" && part.client) pending.set(part.id, part.name);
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
  const pending = pendingCalls(lastCalls);
  const outputs = new Map<string, string>();
  for (const { callId, output } of results) {
    if (!pending.has(callId) || outputs.has(callId)) {
      throw refused(`No tool call found for function call output with call_id ${callId}.`);
    }
    outputs.set(callId, output);
  }
  return [...pending].map(([id, name]) => {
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
 * {@link answerPendingCalls} for a launch that continues `continuation`, if any. Only a run that
 * succeeded handed its calls over: any other owes no result, and takes none.
 */
export async function openingResults(
  scope: OrgScope,
  continuation: RunContinuation | undefined,
  results: readonly ClientToolResult[],
): Promise<TranscriptEntryBody[]> {
  const previous = continuation?.turns.at(-1);
  const lastCalls =
    previous?.status === "success" ? await listLastCalls(scope, previous.runId) : [];
  return answerPendingCalls(lastCalls, results);
}
