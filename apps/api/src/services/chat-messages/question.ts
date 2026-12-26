// SPDX-License-Identifier: Apache-2.0

/**
 * The question of a conversation (`run-question.ts` holds what is one of any run). The call ends its
 * message, `input_required`, with no response: the question is open for as long as that message is
 * the conversation's head. The next one opens on the response, whoever writes it first, and nothing
 * else does: the claim of a message stores it (`claim.ts`).
 */

import { and, eq, or } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { runs } from "@appstrate/db/schema";
import {
  ASK_USER_TOOL_NAME,
  type ChatQuestionReply,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import { QUESTION_ANSWERED_REASON, type TranscriptEntryBody } from "@appstrate/core/transcript";
import type { DbOrTx } from "../../lib/db-helpers.ts";
import { conflict } from "../../lib/errors.ts";
import { badAnswer, questionOf, recordedOutcome, type Question } from "../run-question.ts";
import type { ConversationRef } from "./conversation.ts";
import { firstEntries, headMoved, headOf, onPath, pathTo, turnInFlight } from "./path.ts";

const questionClosed = () =>
  conflict(
    "chat_question_closed",
    "This question takes no answer any more: it was abandoned, or the message that asked it was stopped or failed.",
  );

export const noSuchQuestion = () => badAnswer("This message asked no such question.");

/** The reply without what names its question. */
export const replyIn = ({
  turn_id: _turn,
  call_id: _call,
  ...reply
}: ChatQuestionReply): QuestionReply => reply;

/** The question the message `runId` ended on; `undefined` when it asked none, or has not ended. */
export async function openQuestion(
  orgId: string,
  runId: string | null,
): Promise<Question | undefined> {
  return runId !== null && (await awaitsAnswer(orgId, runId))
    ? questionOf({ orgId }, runId)
    : undefined;
}

/** Whether the head `runId` of a conversation waits for the person's answer. */
export async function awaitsAnswer(
  orgId: string,
  runId: string | null,
  executor: DbOrTx = db,
): Promise<boolean> {
  if (runId === null) return false;
  const [run] = await executor
    .select({ status: runs.status })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  return run?.status === "input_required";
}

/** What the model is asked after an answer given on the card: a request ends on words, not a result. */
export const answeredStep = (): Extract<TranscriptEntryBody, { kind: "step" }> => ({
  kind: "step",
  type: "reprompt",
  level: "info",
  data: {
    reason: QUESTION_ANSWERED_REASON,
    text:
      `Appstrate wrote this, not the user: what they answered is the result of your ` +
      `\`${ASK_USER_TOOL_NAME}\` call, just above. Carry on with what they asked.`,
  },
});

/** A question answered already: by the message `turnId`, and how. */
export interface AnsweredQuestion {
  turnId: string;
  answered: QuestionOutcome;
}

/**
 * What became of the question `reply` answers, which is not, or no longer, that of the head: the
 * answer that came first, else the refusal of this one. A message of the conversation asked it, or a
 * run its path goes on from.
 */
export async function answeredBefore(
  { orgId, sessionId }: ConversationRef,
  reply: ChatQuestionReply,
): Promise<AnsweredQuestion> {
  const path = pathTo(orgId, headOf(orgId, sessionId));
  const [asking] = await db
    .select({ status: runs.status, onPath: onPath(runs.id, path) })
    .from(runs)
    .where(
      and(
        eq(runs.id, reply.turn_id),
        eq(runs.orgId, orgId),
        or(eq(runs.messageSessionId, sessionId), onPath(runs.id, path)),
      ),
    );
  if (!asking) throw badAnswer("This conversation has no such message.");
  if (!TERMINAL_RUN_STATUSES.has(asking.status)) throw turnInFlight();
  const question = await questionOf({ orgId }, reply.turn_id);
  if (question?.callId !== reply.call_id) throw noSuchQuestion();
  if (asking.status !== "input_required") throw questionClosed();
  if (!asking.onPath) throw headMoved();
  const [next] = await db
    .select({ id: runs.id, status: runs.status, opening: firstEntries(1) })
    .from(runs)
    .where(
      and(eq(runs.previousRunId, reply.turn_id), eq(runs.orgId, orgId), onPath(runs.id, path)),
    );
  const answered = recordedOutcome(next?.opening[0]);
  if (next && answered) return { turnId: next.id, answered };
  // Nothing follows it: the message that answered was just taken back, and it is open again.
  throw !next || !TERMINAL_RUN_STATUSES.has(next.status) ? turnInFlight() : headMoved();
}
