// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import { db, toRows } from "@appstrate/db/client";
import { chatSessions, runs } from "@appstrate/db/schema";
import type { ConversationSummary } from "@appstrate/shared-types";
import { conversationKey, inConversation } from "../../lib/run-conversation.ts";
import { unreadRunCondition } from "./run-reads.ts";
import { runCosts, runCounts, subRunsOf, summedRunColumns } from "./sub-runs.ts";

type Message = { id: string; conversationId: string | null; spaceId: string };

const keyOf = (run: Omit<Message, "spaceId">) => run.conversationId ?? run.id;

/**
 * What the conversation of each of `rows` adds up to over `readable`, and its name, in one read. The
 * UNION counts once a run that is below two messages, or below one and a message itself.
 */
export async function readConversations(
  orgId: string,
  readable: SQL,
  actor: Actor | null,
  rows: readonly Message[],
  /** Whether the caller reads the input of the runs of a space, where the name comes from. */
  readsInput: (spaceId: string) => boolean,
): Promise<(row: Message) => ConversationSummary | null> {
  if (rows.length === 0) return () => null;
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
      id: chatSessions.id,
      title: chatSessions.title,
      user_id: chatSessions.userId,
    })
    .from(chatSessions)
    .where(and(eq(chatSessions.orgId, orgId), inArray(chatSessions.exchangeId, keys)));
  const summaries = toRows<ConversationSummary & { key: string; user_id: string | null }>(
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
  return (row) => {
    const found = byKey.get(keyOf(row));
    if (!found) return null;
    const { user_id, id, title, ...summary } = found;
    const own = actor?.type === "user" && actor.id === user_id;
    return {
      ...summary,
      id: own ? id : null,
      title: own || readsInput(row.spaceId) ? title : null,
    };
  };
}
