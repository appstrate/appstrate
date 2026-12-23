// SPDX-License-Identifier: Apache-2.0

/**
 * Retention of the notifications: a daily job deletes the ones created more than
 * `NOTIFICATIONS_RETENTION_DAYS` ago, read or not. The other deletions of the table follow what a
 * row belongs to (its organization, space, run or recipient), so without this one the history of
 * an active recipient grows for ever.
 */

import { notifications } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";
import { sweepExpiredRows } from "../lib/retention-sweep.ts";

/** Deletes the expired notifications and returns how many ({@link sweepExpiredRows}). */
export async function sweepExpiredNotifications(stop?: AbortSignal): Promise<number> {
  const retentionDays = getEnv().NOTIFICATIONS_RETENTION_DAYS;
  const deleted = await sweepExpiredRows(notifications, retentionDays, stop);
  logger.info("Notifications retention sweep finished", { deleted, retentionDays });
  return deleted;
}

export const notificationsRetentionJob: PeriodicJob = {
  name: "notifications-retention",
  schedulerId: "notifications-retention-daily",
  cron: "23 4 * * *", // 04:23 UTC, off-peak, away from the other schedulers.
  run: sweepExpiredNotifications,
};
