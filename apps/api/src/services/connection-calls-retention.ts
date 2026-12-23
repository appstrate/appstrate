// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the call journal: a daily job deletes the `connection_calls` rows older than
 * `CONNECTION_CALLS_RETENTION_DAYS`. It is the table's only purge: with no foreign key, the rows of
 * a deleted organization leave here too, when their window closes.
 */

import { connectionCalls } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";
import { sweepExpiredRows } from "../lib/retention-sweep.ts";

/** Deletes the expired rows and returns how many ({@link sweepExpiredRows}). */
export async function sweepExpiredConnectionCalls(stop?: AbortSignal): Promise<number> {
  const retentionDays = getEnv().CONNECTION_CALLS_RETENTION_DAYS;
  const deleted = await sweepExpiredRows(connectionCalls, retentionDays, stop);
  logger.info("Call journal retention sweep finished", { deleted, retentionDays });
  return deleted;
}

export const connectionCallsRetentionJob: PeriodicJob = {
  name: "connection-calls-retention",
  schedulerId: "connection-calls-retention-daily",
  cron: "37 3 * * *", // 03:37 UTC, off-peak, away from the other schedulers.
  run: sweepExpiredConnectionCalls,
};
