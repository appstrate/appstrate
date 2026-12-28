// SPDX-License-Identifier: Apache-2.0

/**
 * Offboarding sweeper for personal spaces.
 *
 * `removeMember` stamps `spaces.orphaned_at` instead of deleting the space its
 * departing member owned: for 30 days an owner or admin can still convert it to
 * a team space and keep what is in it, and a re-invite inside the window hands
 * it back untouched. This hourly job is what closes that window
 * (`PERSONAL_SPACE_GRACE_DAYS`, RBAC spec §3.6).
 *
 * A COLUMN plus a sweeper, rather than a job row, for the same reason
 * `organizations.deleting_at` is one: `storage_deletion_jobs` is a queue of S3
 * objects, not a generic scheduler, and the reservation belongs on the row
 * whose lifetime it decides.
 *
 * `POST /api/spaces/{id}/sweep-now` runs {@link emptyAndDeletePersonalSpace} on
 * ONE space through the same path, so an administrator never has to wait for
 * this job — and this job is not the only tested route into that routine.
 */

import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import {
  emptyAndDeletePersonalSpace,
  listSweepablePersonalSpaces,
  personalSpaceCutoff,
} from "./spaces.ts";
import { cancelRunsOfDeparted } from "./assistant/erase.ts";
import { recordSharesRemoved } from "./connection-shares.ts";

interface SweepResult {
  sweptSpaces: number;
  failedSpaces: number;
}

/**
 * Empty and delete every orphaned personal space whose window has closed.
 *
 * One space at a time, each in its own transaction and each logged: an
 * organization's worth of drafts is not a single unit of work, and a space that
 * refuses (a package that cannot be re-homed, a storage enqueue that fails)
 * must not hold back the rest. A failure is left for the next pass — every step
 * of the routine is idempotent, so retrying costs nothing. Once `stop` is
 * aborted, the space in progress is the last.
 */
export async function sweepOrphanedPersonalSpaces(
  now = new Date(),
  stop?: AbortSignal,
): Promise<SweepResult> {
  const due = await listSweepablePersonalSpaces(now);
  if (due.length === 0) return { sweptSpaces: 0, failedSpaces: 0 };

  let sweptSpaces = 0;
  let failedSpaces = 0;
  for (const space of due) {
    if (stop?.aborted) break;
    try {
      const { counts, erased, removedShares } = await emptyAndDeletePersonalSpace(
        space.orgId,
        space.id,
        personalSpaceCutoff(now),
      );
      await recordSharesRemoved(null, space.orgId, removedShares, "space_deleted");
      sweptSpaces++;
      logger.info("Swept an orphaned personal space", {
        spaceId: space.id,
        orgId: space.orgId,
        ownerUserId: space.ownerUserId,
        ...counts,
        erasedConversations: erased.conversations,
        erasedRuns: erased.runs,
      });
    } catch (err) {
      failedSpaces++;
      logger.error("Failed to sweep an orphaned personal space", {
        spaceId: space.id,
        orgId: space.orgId,
        error: getErrorMessage(err),
      });
    }
  }

  logger.info("Personal-space sweep finished", { sweptSpaces, failedSpaces, due: due.length });
  return { sweptSpaces, failedSpaces };
}

export const personalSpaceSweeperJob: PeriodicJob = {
  name: "personal-space-sweeper",
  schedulerId: "personal-space-sweeper-hourly",
  cron: "17 * * * *", // off the hour, away from the other schedulers.
  run: async (stop) => {
    // What an exit left running holds its space against the sweep, whenever its window closes.
    await cancelRunsOfDeparted();
    await sweepOrphanedPersonalSpaces(new Date(), stop);
  },
};
