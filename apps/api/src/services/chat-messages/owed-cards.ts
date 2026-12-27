// SPDX-License-Identifier: Apache-2.0

/**
 * The accepted changes of settings a conversation goes on for by itself: those that give its
 * assistant more on an integration (`givesMoreIntegration`).
 *
 * A card is OWED a message from its acceptance until one is told of it, or its notice says why none
 * was. Nothing is stored to say so: it is read from the card, the messages and the notices. It is
 * no longer owed once
 * - a message of the conversation, on any path, was written after it: the date a message tells its
 *   model (`platformPart`) decides, as it does of what that message is told
 *   (`describeProposalAnswers`), so that nothing accepted while a message starts falls between two;
 * - the person asked, after it, for the message being written to stop, however that message ended:
 *   they asked for silence. One accepted between the stop and the end of the message is owed;
 * - the conversation went on another path, for as long as it stays there.
 * After a message under a role preview it opens nothing: that role holds no assistant.
 */

import { and, asc, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { assistantProposals, chatSessions, runs, transcriptEntries } from "@appstrate/db/schema";
import { REPROMPT_PLATFORM_KEY } from "@appstrate/core/transcript";
import { givesMoreIntegration } from "../assistant/proposals.ts";
import type { ConversationRef } from "./conversation.ts";
import { onPath, pathTo } from "./path.ts";
import { STOP_REQUESTED_AT } from "./stop.ts";

/**
 * How far back an acceptance is looked for: far past what a refusal that may pass holds a card
 * (`MESSAGE_WAIT_MS`), and the bound of what the sweep reads. Later, the person's next message
 * tells it.
 */
export const OWED_CARD_MS = 24 * 60 * 60_000;

const head = alias(runs, "head");
const message = alias(runs, "message");

/** The date the message `message` told its model, in one of its first two entries. */
const writtenAfterCard = sql`EXISTS (
  SELECT 1 FROM (
    SELECT e.entry FROM ${transcriptEntries} e WHERE e.run_id = ${message.id} ORDER BY e.id LIMIT 2
  ) opening
  WHERE coalesce(
    opening.entry -> 'data' -> ${sql.raw(`'${REPROMPT_PLATFORM_KEY}'`)} ->> 'now',
    (SELECT part ->> 'now' FROM json_array_elements(opening.entry -> 'parts') part
     WHERE part ->> 'type' = 'platform')
  )::timestamptz >= ${assistantProposals.decidedAt}
)`;

/** When the person stopped the message `message`: one cancelled as a run says only when it ended. */
const stoppedAt = sql`coalesce(
  (${message.metadata} ->> ${STOP_REQUESTED_AT})::timestamptz,
  CASE WHEN ${message.status} = 'cancelled' THEN ${message.completedAt} END
)`;

/**
 * A message stopped since the card was accepted, or written after it. One written after it also
 * started after it: only the transcripts of those are read.
 */
const settledByMessage = sql`EXISTS (
  SELECT 1 FROM ${runs} ${sql.raw('"message"')}
  WHERE ${message.messageSessionId} = ${chatSessions.id} AND (
    ${stoppedAt} >= ${assistantProposals.decidedAt}
    OR (${message.startedAt} >= ${assistantProposals.decidedAt} AND ${writtenAfterCard})
  )
)`;

const settledByNotice = sql`EXISTS (
  SELECT 1 FROM ${transcriptEntries} notice
  WHERE notice.chat_session_id = ${chatSessions.id} AND notice.run_id IS NULL
    AND jsonb_exists(
      (notice.entry -> 'data' -> 'proposal_notice' -> 'proposal_ids')::jsonb, ${assistantProposals.id}
    )
)`;

/** The conversation of each owed card that `which` keeps, the first accepted first. */
async function owed(which: SQL | undefined, until: Date, client: Pick<typeof db, "select">) {
  const rows = await client
    .select({
      id: assistantProposals.id,
      changes: assistantProposals.changes,
      orgId: chatSessions.orgId,
      sessionId: chatSessions.id,
    })
    .from(assistantProposals)
    .innerJoin(
      runs,
      and(eq(runs.id, assistantProposals.runId), eq(runs.orgId, assistantProposals.orgId)),
    )
    .innerJoin(chatSessions, eq(chatSessions.id, runs.messageSessionId))
    .innerJoin(head, eq(head.id, chatSessions.headRunId))
    .where(
      and(
        eq(assistantProposals.status, "applied"),
        gt(assistantProposals.decidedAt, new Date(Date.now() - OWED_CARD_MS)),
        lte(assistantProposals.decidedAt, until),
        which,
        sql`${head.platformCeiling} ->> 'viewAs' IS NULL`,
        onPath(
          assistantProposals.runId,
          pathTo(sql`${chatSessions.orgId}`, sql`${chatSessions.headRunId}`),
        ),
        sql`NOT ${settledByMessage}`,
        sql`NOT ${settledByNotice}`,
      ),
    )
    .orderBy(asc(assistantProposals.decidedAt), asc(assistantProposals.id));
  return rows.filter(givesMoreIntegration);
}

/** The cards accepted up to `until` that the conversation is owed on its current path, by id. */
export async function owedCards(
  { orgId, sessionId }: ConversationRef,
  until = new Date(),
  client: Pick<typeof db, "select"> = db,
): Promise<string[]> {
  const mine = and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId));
  return (await owed(mine, until, client)).map(({ id }) => id);
}

/** The conversations no message holds that are owed a card accepted up to `until`. */
export async function conversationsOwedCards(until: Date): Promise<ConversationRef[]> {
  const rows = await owed(idleConversation, until, db);
  return [
    ...new Map(rows.map(({ orgId, sessionId }) => [sessionId, { orgId, sessionId }])).values(),
  ];
}
