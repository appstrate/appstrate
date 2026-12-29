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
import {
  QUESTION_ANSWERED_REASON,
  type Question,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { DbOrTx } from "../../lib/db-helpers.ts";
import { conflict } from "../../lib/errors.ts";
import { storedOpening } from "../run-opening.ts";
import { badAnswer, questionOf } from "../run-question.ts";
import { judgeAgentAnswer, type AgentReply } from "./agent-answer.ts";
import type { ConversationRef } from "./conversation.ts";
import { headMoved, headOf, onPath, pathTo, turnInFlight } from "./path.ts";

const questionClosed = () =>
  conflict(
    "chat_question_closed",
    "This question takes no answer any more: it was abandoned, or the message that asked it was stopped or failed.",
  );

const noSuchQuestion = () => badAnswer("This conversation asked no such question.");

/** The question the message `runId` ended on; `undefined` when it asked none, or has not ended. */
export async function questionOfHead(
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
 * What a reply given on a card comes to, for a message that goes on from `previousRunId`: the
 * `outcome` of the `question` that run waits with, the reply to give to the agent it launched that
 * asked (`toAgent`), or the answer that came first. `replaces`: the message is another version.
 */
export async function judgeAnswer(
  conversation: ConversationRef,
  userId: string,
  { runId, ...reply }: ChatQuestionReply,
  {
    previousRunId,
    question,
    replaces,
  }: { previousRunId: string | null; question?: Question | undefined; replaces?: boolean },
): Promise<{ outcome?: QuestionReply; toAgent?: AgentReply } | { answered: AnsweredQuestion }> {
  if (question && runId === previousRunId) return { outcome: reply };
  const toAgent = await judgeAgentAnswer(conversation, userId, runId, reply, previousRunId);
  if (toAgent) return "answered" in toAgent ? toAgent : { toAgent };
  if (replaces) throw badAnswer("The message to replace did not follow this question.");
  return { answered: await answeredBefore(conversation, runId) };
}

/**
 * What became of the question of the run `askedRunId`, which is not, or no longer, that of the head:
 * the answer that came first, else the refusal of another one. A message of the conversation asked
 * it, or a run its path goes on from.
 */
async function answeredBefore(
  { orgId, sessionId }: ConversationRef,
  askedRunId: string,
): Promise<AnsweredQuestion> {
  const path = pathTo(orgId, headOf(orgId, sessionId));
  const [asking] = await db
    .select({ status: runs.status, onPath: onPath(runs.id, path) })
    .from(runs)
    .where(
      and(
        eq(runs.id, askedRunId),
        eq(runs.orgId, orgId),
        or(eq(runs.messageSessionId, sessionId), onPath(runs.id, path)),
      ),
    );
  if (!asking) throw noSuchQuestion();
  if (!TERMINAL_RUN_STATUSES.has(asking.status)) throw turnInFlight();
  // One that ended well asked nothing; one cut short may have been asking.
  if (asking.status === "success") throw noSuchQuestion();
  if (asking.status !== "input_required") throw questionClosed();
  if (!asking.onPath) throw headMoved();
  const [next] = await db
    .select({ id: runs.id, status: runs.status, opening: storedOpening })
    .from(runs)
    .where(and(eq(runs.previousRunId, askedRunId), eq(runs.orgId, orgId), onPath(runs.id, path)));
  const answered = next?.opening.answer?.outcome;
  if (next && answered) return { turnId: next.id, answered };
  // Nothing follows it: the message that answered was just taken back, and it is open again.
  throw !next || !TERMINAL_RUN_STATUSES.has(next.status) ? turnInFlight() : headMoved();
}
