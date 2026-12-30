// SPDX-License-Identifier: Apache-2.0

import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { NamedConversationState } from "@appstrate/core/chat-contract";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { asRecord } from "@appstrate/core/safe-json";
import { readAgentAppearance } from "@appstrate/core/validation";
import { db, toRows } from "@appstrate/db/client";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import type { ConversationSummary } from "@appstrate/shared-types";
import { getPackageDisplayName, orgOrSystemFilter } from "../../lib/package-helpers.ts";
import {
  conversationKey,
  inConversation,
  nameServed,
  ownName,
  type NameReader,
} from "../../lib/run-conversation.ts";
import { placedSql } from "../package-activation.ts";
import { unreadRunCondition } from "./run-reads.ts";
import { runCosts, runCounts, subRunsOf, summedRunColumns } from "./sub-runs.ts";

type Message = { id: string; conversationId: string | null };

const keyOf = (run: Message) => run.conversationId ?? run.id;

/**
 * What the conversation of each of `rows` adds up to over `readable`, and its name, in one read. The
 * UNION counts once a run that is below two messages, or below one and a message itself.
 */
export async function readConversations(
  readable: SQL,
  rows: readonly Message[],
  reader: NameReader,
): Promise<(row: Message) => ConversationSummary | null> {
  if (rows.length === 0) return () => null;
  const { orgId, actor } = reader;
  const keys = [...new Set(rows.map(keyOf))];
  const continuing = inArray(runs.conversationId, keys);
  const messages = db
    .select({
      key: conversationKey.as("key"),
      id: runs.id,
      root_run_id: runs.rootRunId,
      ...summedRunColumns,
      // Nested: a select without a join drops the table name of the columns it lists.
      unread: sql<boolean>`${unreadRunCondition(actor)}`.as("unread"),
    })
    .from(runs)
    .where(
      and(
        readable,
        or(inArray(runs.id, keys), continuing),
        // Bounded: only the page's conversations can continue one of its runs.
        inConversation(and(readable, continuing)!),
      ),
    );
  const conversations = db
    .select({
      key: sql<string>`${chatSessions.exchangeId}`.as("key"),
      id: sql`CASE WHEN ${ownName(actor)} THEN ${chatSessions.id} END`.as("id"),
      title: sql`CASE WHEN ${nameServed(reader)} THEN ${chatSessions.title} END`.as("title"),
    })
    .from(chatSessions)
    .where(and(eq(chatSessions.orgId, orgId), inArray(chatSessions.exchangeId, keys)));
  const summaries = toRows<ConversationSummary & { key: string }>(
    await db.execute(sql`
      WITH RECURSIVE messages AS MATERIALIZED ${messages}, ${subRunsOf(orgId, sql`messages`)},
      spent AS (
        SELECT key, id, cost, cost_pricing_status FROM messages
        UNION
        SELECT messages.key, sub_runs.id, sub_runs.cost, sub_runs.cost_pricing_status
        FROM sub_runs JOIN messages ON messages.id = sub_runs.above_id
      )
      SELECT * FROM (
        SELECT key, ${runCounts}, bool_or(unread) AS unread FROM messages GROUP BY key
      ) counts
      JOIN (SELECT key, ${runCosts} FROM spent GROUP BY key) costs USING (key)
      LEFT JOIN ${conversations} named USING (key)`),
  );
  const byKey = new Map(summaries.map(({ key, ...summary }) => [key, summary]));
  return (row) => byKey.get(keyOf(row)) ?? null;
}

/**
 * What the runs of the exchanges `exchangeIds` say of the conversations of `userId` that name them,
 * by exchange, in one read. A sub-run, or a run the assistant launched, acts for them but is not one
 * they sent.
 */
export async function namedConversationStates(
  orgId: string,
  userId: string,
  exchangeIds: readonly string[],
): Promise<Map<string, NamedConversationState>> {
  if (exchangeIds.length === 0) return new Map();
  const keys = [...exchangeIds];
  const sent = and(
    eq(runs.userId, userId),
    isNull(runs.rootRunId),
    isNull(runs.originChatSessionId),
  );
  // Sorted, not filtered, on what they sent: `unread` covers every run of the exchange.
  const last = db
    .selectDistinctOn([conversationKey], {
      exchangeId: conversationKey.as("exchange_id"),
      runId: sql<string>`${runs.id}`.as("run_id"),
      runNumber: runs.runNumber,
      spaceId: runs.spaceId,
      packageId: runs.packageId,
      agentName: runs.agentName,
      generating: inArray(runs.status, [...activeRunStatusValues])
        .mapWith(Boolean)
        .as("generating"),
      unread:
        sql<boolean>`bool_or(${unreadRunCondition({ type: "user", id: userId })}) OVER (PARTITION BY ${conversationKey})`.as(
          "unread",
        ),
    })
    .from(runs)
    .where(
      and(eq(runs.orgId, orgId), or(inArray(runs.id, keys), inArray(runs.conversationId, keys))),
    )
    .orderBy(conversationKey, desc(sql`(${sent}) IS TRUE`), desc(runs.startedAt), desc(runs.id))
    .as("last");
  const rows = await db
    .select({
      exchangeId: last.exchangeId,
      runId: last.runId,
      runNumber: last.runNumber,
      generating: last.generating,
      unread: last.unread,
      packageId: last.packageId,
      agentName: last.agentName,
      agent: { id: packages.id, draftManifest: packages.draftManifest },
    })
    .from(last)
    .leftJoin(
      packages,
      and(eq(packages.id, last.packageId), orgOrSystemFilter(orgId), placedSql(last.spaceId)),
    );
  return new Map(
    rows.map(({ exchangeId, agent, packageId, agentName, ...state }) => [
      exchangeId,
      {
        ...state,
        agent: {
          packageId,
          // An agent its space no longer holds keeps the name its run was stamped with.
          ...(agent
            ? {
                display_name: getPackageDisplayName(agent),
                ...readAgentAppearance(asRecord(agent.draftManifest)),
              }
            : { display_name: agentName ?? packageId, icon: null, color: null }),
        },
      },
    ]),
  );
}
