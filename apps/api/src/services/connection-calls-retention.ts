// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the call journal: a daily job deletes the `connection_calls` rows older than
 * `CONNECTION_CALLS_RETENTION_DAYS`. It is the table's only purge: with no foreign key, the rows of
 * a deleted organization leave here too, when their window closes.
 */

import { asc, inArray, lt } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { connectionCalls } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";

/** The most rows one DELETE removes. */
export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Deletes the rows recorded more than `CONNECTION_CALLS_RETENTION_DAYS` ago, one autocommitted batch
 * at a time, and returns how many. No index leads on `created_at`: the last batch reads the whole
 * journal, once a day. Once `stop` is aborted, the batch in progress is the last.
 */
export async function sweepExpiredConnectionCalls(stop?: AbortSignal): Promise<number> {
  const retentionDays = getEnv().CONNECTION_CALLS_RETENTION_DAYS;
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const expired = db
    .select({ id: connectionCalls.id })
    .from(connectionCalls)
    .where(lt(connectionCalls.createdAt, cutoff))
    .orderBy(asc(connectionCalls.id))
    .limit(SWEEP_BATCH_SIZE);

  let deleted = 0;
  let batch: number;
  do {
    const rows = await db
      .delete(connectionCalls)
      .where(inArray(connectionCalls.id, expired))
      .returning({ id: connectionCalls.id });
    batch = rows.length;
    deleted += batch;
  } while (batch === SWEEP_BATCH_SIZE && !stop?.aborted);

  logger.info("Call journal retention sweep finished", { deleted, retentionDays });
  return deleted;
}

export const connectionCallsRetentionJob: PeriodicJob = {
  name: "connection-calls-retention",
  schedulerId: "connection-calls-retention-daily",
  cron: "37 3 * * *", // 03:37 UTC, off-peak, away from the other schedulers.
  run: sweepExpiredConnectionCalls,
};
