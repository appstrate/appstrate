// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { db } from "./client.ts";
import { chatSessions, runs } from "./schema/index.ts";

/** No message of the outer `chat_sessions` row is running: its head, if it has one, has ended. */
export const idleConversation: SQL = sql`NOT EXISTS (SELECT 1 FROM ${runs}
  WHERE ${eq(runs.id, chatSessions.headRunId)} AND ${inArray(runs.status, [...activeRunStatusValues])})`;

/**
 * The ids of a conversation's runs, as a subquery: its messages, the runs it launched and every run
 * of their trees. A run one of them launched through the MCP server is a root of its own, not among
 * them. An arm each rather than an OR, so that each reads its own index. Access is the caller's to
 * check, a message's included.
 */
export function conversationRunIds(orgId: string, chatSessionId: string) {
  const root = alias(runs, "root");
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), eq(runs.originChatSessionId, chatSessionId)))
    .unionAll(
      db
        .select({ id: runs.id })
        .from(runs)
        .innerJoin(root, eq(runs.rootRunId, root.id))
        .where(
          and(
            eq(runs.orgId, orgId),
            eq(root.orgId, orgId),
            eq(root.originChatSessionId, chatSessionId),
          ),
        ),
    )
    .unionAll(
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.orgId, orgId), eq(runs.messageSessionId, chatSessionId))),
    );
}
