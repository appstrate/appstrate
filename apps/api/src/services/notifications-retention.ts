// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the notifications: a daily job deletes the ones created more than
 * `NOTIFICATIONS_RETENTION_DAYS` ago, read or not. The other deletions of the table follow what a
 * row belongs to (its organization, space, run or recipient), so without this one the history of
 * an active recipient grows for ever.
 */

import { asc, inArray, lt } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { notifications } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";

/** The most rows one DELETE removes. */
export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Deletes the expired notifications, one autocommitted batch at a time, and returns how many. No
 * index leads on `created_at`: a batch reads the whole table, once a day. Once `stop` is aborted,
 * the batch in progress is the last.
 */
export async function sweepExpiredNotifications(stop?: AbortSignal): Promise<number> {
  const retentionDays = getEnv().NOTIFICATIONS_RETENTION_DAYS;
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const expired = db
    .select({ id: notifications.id })
    .from(notifications)
    .where(lt(notifications.createdAt, cutoff))
    .orderBy(asc(notifications.id))
    .limit(SWEEP_BATCH_SIZE);

  let deleted = 0;
  let batch: number;
  do {
    const rows = await db
      .delete(notifications)
      .where(inArray(notifications.id, expired))
      .returning({ id: notifications.id });
    batch = rows.length;
    deleted += batch;
  } while (batch === SWEEP_BATCH_SIZE && !stop?.aborted);

  logger.info("Notifications retention sweep finished", { deleted, retentionDays });
  return deleted;
}

export const notificationsRetentionJob: PeriodicJob = {
  name: "notifications-retention",
  schedulerId: "notifications-retention-daily",
  cron: "23 4 * * *", // 04:23 UTC, off-peak, away from the other schedulers.
  run: sweepExpiredNotifications,
};
