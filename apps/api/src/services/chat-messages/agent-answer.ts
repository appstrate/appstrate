// SPDX-License-Identifier: Apache-2.0

/**
 * The reply of the person to a question of an agent their conversation launched, given on its card. It
 * is a part of their message, which goes on from the conversation like any other: its model passes the
 * reply on with `continue_run`. What the person gave reaches the agent as they gave it: the launch that
 * answers the run reads it here ({@link repliedInMessage}), not from what the model wrote.
 *
 * All of it is judged on one path of the conversation (`path.ts`): the same question may be answered
 * once on each.
 */

import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { AGENT_ANSWER_PART_TYPE, type SubmittedChatMessage } from "@appstrate/core/chat-message";
import {
  agentQuestionReplySchema,
  type AskedQuestion,
  type QuestionReply,
} from "@appstrate/core/question";
import type { AgentAnswerPart, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { Actor } from "../../lib/actor.ts";
import { invalidRequest } from "../../lib/errors.ts";
import { alreadyAnswered, notAwaitingAnswer, type AnswerDoor } from "../run-answer.ts";
import { answersText, checkReply, questionOf } from "../run-question.ts";
import type { ConversationRef } from "./conversation.ts";
import { headOf, onPath, pathTo } from "./path.ts";
import type { AnsweredQuestion } from "./question.ts";

/** A reply to an agent, and the message that holds it. */
export interface RepliedOnCard {
  turnId: string;
  reply: QuestionReply;
}

/** The reply to the run `runId` that a message of `path` holds. */
async function repliedOn(
  path: SQL,
  orgId: string,
  runId: string,
): Promise<RepliedOnCard | undefined> {
  const [row] = await db
    .select({ turnId: transcriptEntries.runId, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.kind, "message"),
        onPath(transcriptEntries.runId, path),
        sql`EXISTS (
          SELECT 1 FROM json_array_elements(CASE WHEN ${transcriptEntries.entry} ->> 'role' = 'user'
            THEN ${transcriptEntries.entry} -> 'parts' ELSE '[]'::json END) part
          WHERE part ->> 'type' = 'agent_answer' AND part ->> 'runId' = ${runId})`,
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(1);
  const part = row && agentAnswerIn(row.entry);
  return part && { turnId: row.turnId!, reply: part.reply };
}

const agentAnswerIn = (entry: TranscriptEntryBody): AgentAnswerPart | undefined =>
  entry.kind === "message" && entry.role === "user"
    ? entry.parts.find((part) => part.type === "agent_answer")
    : undefined;

/** The reply to the run `askedRunId` that the message `messageRunId` itself holds, if it is one. */
export const repliedInMessage = (orgId: string, messageRunId: string, askedRunId: string) =>
  repliedOn(sql`(SELECT ${messageRunId}::text)`, orgId, askedRunId);

/** What a run of the conversation asked, as its message's tools need it to answer. */
export interface AskedOfConversation {
  spaceId: string;
  questions: AskedQuestion[];
  /** What the person replied on its card, in the message `turnId` of the path. */
  replied?: RepliedOnCard;
}

/** The question the run `runId`, launched on the conversation's current path, ended on. */
export async function askedOfConversation(
  { orgId, sessionId }: ConversationRef,
  runId: string,
): Promise<AskedOfConversation | undefined> {
  const path = pathTo(orgId, headOf(orgId, sessionId));
  const [run] = await db
    .select({ spaceId: runs.spaceId })
    .from(runs)
    .where(and(launchedFrom(path, orgId, sessionId, runId), eq(runs.status, "input_required")));
  if (!run) return undefined;
  const [question, replied] = await Promise.all([
    questionOf({ orgId }, runId),
    repliedOn(path, orgId, runId),
  ]);
  return (
    question && {
      spaceId: run.spaceId,
      questions: question.questions,
      ...(replied ? { replied } : {}),
    }
  );
}

/** The run `runId`, launched by a message of `path` in the conversation `sessionId`. */
const launchedFrom = (path: SQL, orgId: string, sessionId: string, runId: string) =>
  and(
    eq(runs.id, runId),
    eq(runs.orgId, orgId),
    eq(runs.originChatSessionId, sessionId),
    onPath(runs.originRunId, path),
  );

type Submitted = Pick<AgentAnswerPart, "runId" | "reply">;

/** The reply a new message brings, or the one its entry holds when it is said again. */
export function submittedAgentAnswer(
  message: SubmittedChatMessage | undefined,
  again: TranscriptEntryBody | undefined,
): Submitted | undefined {
  const part = message?.parts.find(({ type }) => type === AGENT_ANSWER_PART_TYPE);
  if (part) return agentQuestionReplySchema.parse(part.data);
  return again && agentAnswerIn(again);
}

/**
 * Judge a reply for a message that goes on from `previousRunId`, before it is one: the run is one the
 * messages up to there launched for this person, and it waits for the answer. Only the reply is the
 * request's: what was asked, and by whom, is read here. Answered already on a card, the one that came
 * first is told; any other way, it is refused.
 */
export async function resolveAgentAnswer(
  { orgId, sessionId }: ConversationRef,
  userId: string,
  { runId, reply }: Submitted,
  previousRunId: SQL | string | null,
): Promise<{ part: AgentAnswerPart } | { answered: AnsweredQuestion }> {
  const path = pathTo(orgId, previousRunId);
  const [asked] = await db
    .select({ status: runs.status, agent: runs.agentName, packageId: runs.packageId })
    .from(runs)
    .where(and(launchedFrom(path, orgId, sessionId, runId), eq(runs.userId, userId)));
  if (!asked) throw invalidRequest("This conversation launched no such run.", "message");
  const replied = await repliedOn(path, orgId, runId);
  if (replied) return { answered: { turnId: replied.turnId, answered: replied.reply } };
  if (asked.status !== "input_required") {
    throw notAwaitingAnswer({ id: runId, status: asked.status });
  }
  const [next] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.previousRunId, runId), eq(runs.orgId, orgId), onPath(runs.originRunId, path)),
    )
    .limit(1);
  if (next) throw alreadyAnswered(runId, next.id);
  const question = await questionOf({ orgId }, runId);
  if (!question) throw notAwaitingAnswer({ id: runId, status: asked.status });
  const { questions } = question;
  checkReply(questions, reply, "message");
  const agent = asked.agent ?? asked.packageId ?? "";
  return { part: { type: "agent_answer", runId, agent, questions, reply } };
}

/**
 * What the model reads of a reply. The questions are the agent's words, which it has from the run's
 * result: they are not repeated among the user's.
 */
export function agentAnswerText({ runId, agent, reply }: AgentAnswerPart): string {
  const head = `[The user replied on the card of the agent ${JSON.stringify(agent)} (run \`${runId}\`). Pass it on with \`continue_run\`: the agent gets it as they gave it.]`;
  return "skipped" in reply
    ? `${head}\nNo answer: the agent goes on without one.`
    : `${head}\n${answersText(reply.answers)}`;
}

/**
 * Among the runs that continue one that asked (`AnswerDoor.again`): those a version of the
 * conversation left behind launched, when none was on the path of the message `messageRunId`. The
 * question was put on that path too, and is answered once there. True of nothing but a run that this
 * same conversation launched, answered from it alone, for the same person.
 */
function answeredOnOtherPaths(messageRunId: string, actor: Actor): SQL {
  if (actor.type !== "user") return sql`false`;
  // The table is named: alone in its query, drizzle would leave it out, and the subqueries' own
  // columns would be read instead.
  const path = pathTo(sql`${runs}.org_id`, messageRunId);
  return sql`(
    ${runs}.user_id = ${actor.id}
    AND ${runs}.origin_chat_session_id = (
      SELECT message.message_session_id FROM ${runs} message
      WHERE message.id = ${messageRunId} AND message.org_id = ${runs}.org_id)
    AND EXISTS (
      SELECT 1 FROM ${runs} asked
      WHERE asked.id = ${runs}.previous_run_id AND asked.user_id = ${runs}.user_id
        AND asked.origin_chat_session_id = ${runs}.origin_chat_session_id
        AND ${onPath(sql`asked.origin_run_id`, path)})
    AND NOT EXISTS (
      SELECT 1 FROM ${runs} other
      WHERE other.previous_run_id = ${runs}.previous_run_id
        AND (other.origin_chat_session_id IS DISTINCT FROM ${runs}.origin_chat_session_id
          OR ${onPath(sql`other.origin_run_id`, path)} IS NOT FALSE))
  )`;
}

/**
 * The door of `by`, for a launch that may do `replays` again, send an answer again (`resends`), or
 * answer on a path of its conversation of its own.
 */
export function answerDoor(
  by: Pick<AnswerDoor, "actor" | "runId">,
  { replays, resends }: { replays?: string | undefined; resends?: boolean | undefined } = {},
): AnswerDoor {
  const again = or(
    replays === undefined ? undefined : eq(runs.id, replays),
    by.runId === null || by.actor === null ? undefined : answeredOnOtherPaths(by.runId, by.actor),
  );
  return { ...by, resends, ...(again ? { again } : {}) };
}
