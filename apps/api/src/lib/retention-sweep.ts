// SPDX-License-Identifier: Apache-2.0

/** The batched deletion of the daily retention jobs whose window is an age in days. */

import { and, asc, inArray, lt } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";

/** The most rows one DELETE removes. */
export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Deletes the rows of `table` created more than `retentionDays` ago, one autocommitted batch at a
 * time, and returns how many. Neither swept table has an index that leads on `created_at`: the last
 * batch reads the whole table, once a day. Once `stop` is aborted, the batch in progress is the last.
 */
export async function sweepExpiredRows(
  table: PgTable & { id: AnyPgColumn; createdAt: AnyPgColumn },
  retentionDays: number,
  stop?: AbortSignal,
): Promise<number> {
  const isExpired = lt(table.createdAt, new Date(Date.now() - retentionDays * 86_400_000));
  const expired = db
    .select({ id: table.id })
    .from(table as PgTable)
    .where(isExpired)
    .orderBy(asc(table.id))
    .limit(SWEEP_BATCH_SIZE);

  let deleted = 0;
  let batch: number;
  do {
    const rows = await db
      .delete(table)
      // The age again: a row moved to now since the batch was chosen stays.
      .where(and(inArray(table.id, expired), isExpired))
      .returning({ id: table.id });
    batch = rows.length;
    deleted += batch;
  } while (batch === SWEEP_BATCH_SIZE && !stop?.aborted);
  return deleted;
}
