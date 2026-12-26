// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a run is a message of a conversation (`runs.message_session_id`), as a loaded row and as
 * SQL. A message is a run of the assistant's agent, but no list, count, limit or notice of runs
 * takes it for one: each asks this, and says so where it does not (usage and cost count it).
 */

import { and, eq, isNull, sql, type Column, type SQL } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";

/** A run told apart from a message: every loader of a run that is judged selects the column. */
export interface MaybeMessage {
  messageSessionId: string | null;
}

export function isChatMessage<T extends MaybeMessage>(
  run: T,
): run is T & { messageSessionId: string } {
  return run.messageSessionId !== null;
}

/**
 * The conversation the run `runId` is a message of, NULL for any other run, as a value to insert:
 * the row of a ledger or journal that names a message names its conversation too, and keeps it once
 * the run is gone.
 */
export function messageSessionOf(runId: string, orgId: string): SQL<string | null> {
  return sql<string | null>`(SELECT ${runs.messageSessionId} FROM ${runs}
    WHERE ${and(eq(runs.id, runId), eq(runs.orgId, orgId))})`;
}

/** `run`: another alias of the table. */
export function notChatMessage(run: { messageSessionId: Column } = runs): SQL {
  return isNull(run.messageSessionId);
}
