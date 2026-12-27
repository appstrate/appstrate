// SPDX-License-Identifier: Apache-2.0

/**
 * The reply of the person to a question of an agent their conversation launched, given on its card. It
 * is what their message holds, which goes on from the conversation like any other: its model passes the
 * reply on with `continue_run`. What the person gave reaches the agent as they gave it, whichever
 * message of the conversation passes it on, and whatever its model writes in its place: the launch that
 * answers the run reads it here ({@link personsReply}).
 *
 * A message is judged on one path of the conversation (`path.ts`); the question is answered once
 * whatever the path: a reply that no run was given yet may be sent again, or changed.
 */

import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { platformToolName } from "@appstrate/core/integration";
import type { AskedQuestion, QuestionReply } from "@appstrate/core/question";
import type { AgentAnswerPart, TranscriptEntryBody } from "@appstrate/core/transcript";
import { askingColumns, assertAwaits, notAwaitingAnswer } from "../run-answer.ts";
import { answersText, checkReply, questionOf } from "../run-question.ts";
import type { ConversationRef } from "./conversation.ts";
import { headOf, onPath, pathTo } from "./path.ts";
import type { AnsweredQuestion } from "./question.ts";

/** A reply to an agent, and the message that holds it. */
interface RepliedOnCard {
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

export const agentAnswerIn = (entry: TranscriptEntryBody): AgentAnswerPart | undefined =>
  entry.kind === "message" && entry.role === "user"
    ? entry.parts.find((part) => part.type === "agent_answer")
    : undefined;

/** The reply to the run `askedRunId` that the message `messageRunId`, or one before it, holds. */
export const personsReply = (orgId: string, messageRunId: string, askedRunId: string) =>
  repliedOn(pathTo(orgId, messageRunId), orgId, askedRunId);

/** What a run of the conversation asked, as its message's tools need it to answer. */
export interface AskedOfConversation {
  spaceId: string;
  questions: AskedQuestion[];
  /** What the person replied on its card, in a message of the path. */
  replied?: QuestionReply;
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
      ...(replied ? { replied: replied.reply } : {}),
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

/**
 * What a reply to the run `runId` comes to, for a message that goes on from `previousRunId`: the part
 * it holds, or the reply a message up to there holds already; `undefined` when none of them launched
 * that run for this person. Refused when the run was answered any other way, or waits no more. Only the
 * reply is the request's: what was asked, and by whom, is read here.
 */
export async function judgeAgentAnswer(
  { orgId, sessionId }: ConversationRef,
  userId: string,
  runId: string,
  reply: QuestionReply,
  previousRunId: string | null,
): Promise<{ part: AgentAnswerPart } | { answered: AnsweredQuestion } | undefined> {
  const path = pathTo(orgId, previousRunId);
  const [asked] = await db
    .select({ ...askingColumns, agent: runs.agentName, packageId: runs.packageId })
    .from(runs)
    .where(and(launchedFrom(path, orgId, sessionId, runId), eq(runs.userId, userId)));
  if (!asked) return undefined;
  const replied = await repliedOn(path, orgId, runId);
  if (replied) return { answered: { turnId: replied.turnId, answered: replied.reply } };
  const by = { actor: { type: "user", id: userId }, runId: previousRunId } as const;
  await assertAwaits(db, orgId, asked, by);
  const question = await questionOf({ orgId }, runId);
  if (!question) throw notAwaitingAnswer(asked);
  const { questions } = question;
  checkReply(questions, reply);
  const agent = asked.agent ?? asked.packageId ?? "";
  return { part: { type: "agent_answer", runId, agent, questions, reply } };
}

/**
 * What the model reads of a reply. The questions are the agent's words, which it has from the run's
 * result: they are not repeated among the user's.
 */
export function repliedText({ runId, agent, reply }: AgentAnswerPart): string {
  const head = `[The user replied on the card of the agent ${JSON.stringify(agent)} (run \`${runId}\`). Pass it on with \`${platformToolName("continue_run")}\`: the agent gets it as they gave it.]`;
  return "skipped" in reply
    ? `${head}\nNo answer: the agent goes on without one.`
    : `${head}\n${answersText(reply.answers)}`;
}
