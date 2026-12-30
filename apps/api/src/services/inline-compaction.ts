// SPDX-License-Identifier: Apache-2.0

/**
 * Inline-run compaction.
 *
 * Daily job that NULLs the manifest+prompt of shadow packages older
 * than `INLINE_RUN_LIMITS.retention_days`, deletes their runs' transcript
 * entries and erases what was said to them: the message and the reported history.
 * Preserves the rest of `runs` (id, input, status, cost, duration, tokens) for
 * accounting. Cascade delete is NEVER used — a hard DELETE on a shadow
 * package would cascade to `runs` via FK.
 *
 * Retention is driven by `INLINE_RUN_LIMITS.retention_days`
 * (`apps/api/src/services/run-limits.ts`); there is no `docs/specs/` directory
 * in this repo.
 */

import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs, transcriptEntries } from "@appstrate/db/schema";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { logger } from "../lib/logger.ts";
import type { PeriodicJob } from "../lib/periodic-job.ts";
import { inIds } from "../lib/sql-lists.ts";
import { getInlineRunLimits } from "./run-limits.ts";

// ---------------------------------------------------------------------------
// Core compaction — shared by the periodic job and tests
// ---------------------------------------------------------------------------

interface CompactionResult {
  compactedPackages: number;
  deletedTranscriptEntries: number;
}

/**
 * Compact shadow packages older than `retentionDays`. Safe to call outside
 * the periodic job (tests invoke it directly). Idempotent — repeatedly
 * NULLing already-NULLed manifests is cheap and does not re-wake rows.
 */
export async function compactInlineRuns(retentionDays: number): Promise<CompactionResult> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

  // 1. Find candidate shadow ids, once: both steps below act on the same rows.
  //
  //    Exclude shadows that still have an active run — compacting under a
  //    running job would truncate its logs mid-flight. Operators who lower
  //    retention_days near the timeout ceiling (or hung jobs that outlive it)
  //    would otherwise lose in-progress logs. Active shadows are picked up
  //    on the next daily pass once their runs terminate.
  const candidates = await db
    .select({ id: packages.id })
    .from(packages)
    .where(
      and(
        eq(packages.ephemeral, true),
        lt(packages.createdAt, cutoff),
        // Filter out already-compacted rows. draft_manifest becomes '{}'
        // after compaction — retest with jsonb equality.
        sql`${packages.draftManifest} <> '{}'::jsonb`,
        // No active run referencing this shadow.
        sql`NOT EXISTS (
          SELECT 1 FROM ${runs}
          WHERE ${runs.packageId} = ${packages.id}
            AND ${inArray(runs.status, [...activeRunStatusValues])}
        )`,
      ),
    );

  if (candidates.length === 0) {
    return { compactedPackages: 0, deletedTranscriptEntries: 0 };
  }

  const candidateIds = candidates.map((c) => c.id);

  // 2. Delete the transcript entries of their runs, and erase what was said to them.
  //    Before the packages are emptied: an emptied one is no candidate any more,
  //    so a pass cut short between the two would leave its transcripts for ever.
  await db
    .update(runs)
    .set({ message: null, messageAuthored: null, reportedHistory: null })
    .where(
      and(
        inIds(runs.packageId, candidateIds),
        or(isNotNull(runs.message), isNotNull(runs.reportedHistory)),
      ),
    );
  const deletedEntries = await db
    .delete(transcriptEntries)
    .where(
      inArray(
        transcriptEntries.runId,
        db.select({ id: runs.id }).from(runs).where(inIds(runs.packageId, candidateIds)),
      ),
    )
    .returning({ id: transcriptEntries.id });
  const deletedTranscriptEntries = deletedEntries.length;

  // 3. NULL the manifest + prompt on the shadow rows.
  await db
    .update(packages)
    .set({
      draftManifest: {},
      draftContent: "",
      updatedAt: new Date(),
    })
    .where(inIds(packages.id, candidateIds));

  logger.info("Inline compaction finished", {
    compactedPackages: candidateIds.length,
    deletedTranscriptEntries,
    retentionDays,
  });

  return { compactedPackages: candidateIds.length, deletedTranscriptEntries };
}

export const inlineCompactionJob: PeriodicJob = {
  name: "inline-compaction",
  schedulerId: "inline-compaction-daily",
  cron: "0 3 * * *", // 03:00 UTC daily — off-peak.
  run: () => compactInlineRuns(getInlineRunLimits().retention_days),
};
