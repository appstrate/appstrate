// SPDX-License-Identifier: Apache-2.0

/**
 * What the thread's lines read off a call's response, where the context panel reads it: the
 * response part behind each tool-call part (`chat-thread.ts` puts the call and its response on
 * the part's `artifact`).
 */

import * as React from "react";
import { useAuiState, type ThreadMessage } from "@assistant-ui/react";
import type { ToolResponsePart } from "./chat-thread.ts";
import { outcomeSpaceOf } from "./conversation-scope.ts";
import { responseOutcome, type CallOutcome } from "@appstrate/ui/transcript/tool-presentation";
import { callRecordOf } from "./chat-thread.ts";

/** A call's outcome, read once when its response lands. */
export type StoredResult = CallOutcome;

export type StoredResults = ReadonlyMap<string, StoredResult>;

/** The resolved space rides on the call's outcome, success or failure. */
export function callPartSpaceOf(part: { stored?: StoredResult | undefined }): string | undefined {
  return outcomeSpaceOf(part.stored);
}

/** The responses of the tool calls of `message`, by call id. */
export function responsesOf(message: ThreadMessage): Map<string, ToolResponsePart> {
  const responses = new Map<string, ToolResponsePart>();
  for (const part of message.content) {
    if (part.type !== "tool-call") continue;
    const response = callRecordOf(part)?.response;
    if (response) responses.set(part.toolCallId, response);
  }
  return responses;
}

function sameEntries(a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/**
 * Keeps the last map while its entries are the same objects: the message in progress is
 * converted again on every piece, its stored responses are not, and a fresh map would re-render
 * forever.
 */
function stableResponsesSelector() {
  let last: ReadonlyMap<string, ToolResponsePart> = new Map();
  return (s: { message: ThreadMessage }) => {
    const next = responsesOf(s.message);
    if (!sameEntries(last, next)) last = next;
    return last;
  };
}

/** The current message's stored results, by call id: a new value only when one lands. */
export function useStoredResults(): StoredResults {
  const [select] = React.useState(stableResponsesSelector);
  const responses = useAuiState(select);
  return React.useMemo(() => {
    const results = new Map<string, StoredResult>();
    for (const [id, response] of responses) results.set(id, responseOutcome(response)!);
    return results;
  }, [responses]);
}
