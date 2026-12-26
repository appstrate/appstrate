// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

type AskingRun = Pick<
  EnrichedRun,
  "status" | "question" | "answered_by_run_id" | "can_reply" | "userId"
>;

/**
 * What the reader of a run that waits for an answer may do about it: `answer` it; `reply` to their
 * assistant, whose questions the chat answers; open the `conversation` that launched it for them,
 * which answers it. Else they are told why nobody may, or whom it waits for (`others`).
 */
export type PendingQuestion =
  "answer" | "reply" | "conversation" | "purged" | "nobody" | "unable" | "others";

/** {@link PendingQuestion}; `null` for a run that waits for no answer, or whose detail is not read. */
export function pendingQuestion(run: AskingRun, viewerId: string | undefined) {
  const { question } = run;
  if (run.status !== "input_required" || !question || run.answered_by_run_id !== null) return null;
  return caseOf(run, question, viewerId);
}

function caseOf(
  { can_reply, userId }: AskingRun,
  { asked, awaiting, can_answer, can_abandon }: NonNullable<EnrichedRun["question"]>,
  viewerId: string | undefined,
): PendingQuestion {
  if (awaiting === null) return "nobody";
  if (can_reply) return "reply";
  if (awaiting === "chat" && userId === viewerId) return "conversation";
  if (asked === null) return "purged";
  if (can_answer) return "answer";
  // Awaited, but what the run executed is not theirs to launch, or is gone.
  return can_abandon ? "unable" : "others";
}
