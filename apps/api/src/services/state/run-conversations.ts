// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import type { AgentConversationState } from "@appstrate/core/chat-contract";
import { asRecord } from "@appstrate/core/safe-json";
import { readAgentAppearance } from "@appstrate/core/validation";
import { db, toRows } from "@appstrate/db/client";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { packages, runs } from "@appstrate/db/schema";
import type { ConversationSummary } from "@appstrate/shared-types";
import { getPackageDisplayName, orgOrSystemFilter } from "../../lib/package-helpers.ts";
import { conversationKey, inConversation } from "../../lib/run-conversation.ts";
import { placedSql } from "../package-activation.ts";
import { unreadRunCondition } from "./run-reads.ts";
import { runCosts, runCounts, subRunsOf, summedRunColumns } from "./sub-runs.ts";

type Message = { id: string; conversationId: string | null };

const keyOf = (run: Message) => run.conversationId ?? run.id;

/**
 * What the conversation of each of `rows` adds up to over `readable`, in one read. The UNION counts
 * once a run that is below two messages, or below one and a message itself.
 */
export async function readConversations(
  orgId: string,
  readable: SQL,
  actor: Actor | null,
  rows: readonly Message[],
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
      JOIN (SELECT key, ${runCosts} FROM spent GROUP BY key) costs USING (key)`),
  );
  const byKey = new Map(summaries.map(({ key, ...summary }) => [key, summary]));
  return (row) => byKey.get(keyOf(row)) ?? null;
}

/**
 * What the last messages `headRunIds` of agent conversations of `userId` say of them, by run, in one
 * read.
 */
export async function agentConversationStates(
  orgId: string,
  userId: string,
  headRunIds: readonly string[],
): Promise<Map<string, AgentConversationState>> {
  if (headRunIds.length === 0) return new Map();
  const rows = await db
    .select({
      runId: runs.id,
      runNumber: runs.runNumber,
      status: runs.status,
      unread: unreadRunCondition({ type: "user", id: userId }).mapWith(Boolean),
      packageId: runs.packageId,
      agentName: runs.agentName,
      agent: { id: packages.id, draftManifest: packages.draftManifest },
    })
    .from(runs)
    .leftJoin(
      packages,
      and(eq(packages.id, runs.packageId), orgOrSystemFilter(orgId), placedSql(runs.spaceId)),
    )
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, [...headRunIds])));
  return new Map(
    rows.map(({ runId, runNumber, status, unread, packageId, agentName, agent }) => [
      runId,
      {
        runNumber,
        generating: ACTIVE_RUN_STATUSES.has(status),
        unread,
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
