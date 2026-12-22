// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the call journal: a daily job deletes the `connection_calls` rows older than
 * `CONNECTION_CALLS_RETENTION_DAYS`. It is the table's only purge: with no foreign key, the rows of
 * a deleted organization leave here too, when their window closes.
 */

import { and, asc, gt, lt, lte, max, min } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { connectionCalls } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { createQueue } from "../infra/queue/index.ts";
import type { JobQueue } from "../infra/queue/index.ts";
import { logger } from "../lib/logger.ts";
import { callsKeptSince } from "./connection-calls.ts";

/** Rows one pass of the sweep reads, and so the most one DELETE removes. */
export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Deletes the rows recorded more than `retentionDays` ago and returns how many. No index leads on
 * `created_at`: the sweep walks the primary key from its start, one autocommitted batch at a time.
 *
 * Invariant: `created_at` follows `id`, up to the overlap of concurrent inserts, so a whole batch
 * with no expired row means none lies beyond it. Inside a batch the order does not matter: each row
 * is judged on its own date. `afterId` only grows, so the walk ends; a row it leaves behind (its id
 * taken before the walk, committed after) is met again by the next sweep, as is what `stop`,
 * read between two batches, leaves.
 */
export async function sweepExpiredConnectionCalls(
  retentionDays: number,
  stop?: AbortSignal,
): Promise<number> {
  const cutoff = callsKeptSince(retentionDays);
  let deleted = 0;
  let afterId = 0;

  while (!stop?.aborted) {
    const batch = db
      .select({ id: connectionCalls.id, createdAt: connectionCalls.createdAt })
      .from(connectionCalls)
      .where(gt(connectionCalls.id, afterId))
      .orderBy(asc(connectionCalls.id))
      .limit(SWEEP_BATCH_SIZE)
      .as("batch");
    const [bounds] = await db
      .select({ lastId: max(batch.id), oldest: min(batch.createdAt) })
      .from(batch);
    if (!bounds?.lastId || !bounds.oldest || bounds.oldest >= cutoff) break;

    // Both ends are known ids: Postgres reads this range of the primary key, never the whole table.
    const rows = await db
      .delete(connectionCalls)
      .where(
        and(
          gt(connectionCalls.id, afterId),
          lte(connectionCalls.id, bounds.lastId),
          lt(connectionCalls.createdAt, cutoff),
        ),
      )
      .returning({ id: connectionCalls.id });
    deleted += rows.length;
    afterId = bounds.lastId;
  }

  logger.info(`Call journal retention sweep ${stop?.aborted ? "stopped" : "finished"}`, {
    deleted,
    retentionDays,
  });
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
      // Read here, not carried by the job: Redis holds the next job, built with the value of the
      // process that scheduled it.
      await sweepExpiredConnectionCalls(getEnv().CONNECTION_CALLS_RETENTION_DAYS, stop.signal);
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
