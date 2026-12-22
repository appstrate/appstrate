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
import { createQueue } from "../infra/queue/index.ts";
import type { JobQueue } from "../infra/queue/index.ts";
import { logger } from "../lib/logger.ts";

/** The most rows one DELETE removes. */
export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Deletes the rows recorded more than `CONNECTION_CALLS_RETENTION_DAYS` ago, one autocommitted batch
 * at a time, and returns how many. The window is read here, not carried by the job: Redis holds the
 * next one, built with the value of the process that scheduled it. No index leads on `created_at`:
 * the last batch reads the whole journal, once a day. Once `stop` is aborted, the batch in progress is
 * the last.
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

const QUEUE_NAME = "connection-calls-retention";
const JOB_NAME = "sweep-expired-connection-calls";
const SCHEDULER_ID = "connection-calls-retention-daily";
const DAILY_CRON = "37 3 * * *"; // 03:37 UTC, off-peak, away from the other schedulers.

let retentionQueue: JobQueue<Record<string, never>> | null = null;
/** Aborted at shutdown: closing the queue waits for the sweep in progress. */
let stop = new AbortController();

async function getQueue(): Promise<JobQueue<Record<string, never>>> {
  if (!retentionQueue) {
    retentionQueue = await createQueue<Record<string, never>>(QUEUE_NAME);
  }
  return retentionQueue;
}

/** Start the worker + register the daily repeatable scheduler. */
export async function initConnectionCallsRetentionWorker(): Promise<void> {
  const queue = await getQueue();
  stop = new AbortController();

  queue.process(
    async () => {
      await sweepExpiredConnectionCalls(stop.signal);
    },
    { concurrency: 1 },
  );

  await queue.upsertScheduler(
    SCHEDULER_ID,
    { pattern: DAILY_CRON, tz: "UTC" },
    { name: JOB_NAME, data: {} },
  );

  logger.info("Call journal retention worker started", { cron: DAILY_CRON });
}

/** Graceful shutdown — part of the boot.ts shutdown ordering. */
export async function shutdownConnectionCallsRetentionWorker(): Promise<void> {
  stop.abort();
  await retentionQueue?.shutdown();
  retentionQueue = null;
}
