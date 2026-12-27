// SPDX-License-Identifier: Apache-2.0

/** The batched deletion of the daily retention jobs whose window is an age in days. */

import { and, asc, lt, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";

export const SWEEP_BATCH_SIZE = 5_000;

type SweptTable = PgTable & { id: AnyPgColumn; createdAt: AnyPgColumn };

/** Deletes at most `SWEEP_BATCH_SIZE` of the rows created before `cutoff`, and returns their ids. */
export function deleteExpiredBatch(table: SweptTable, cutoff: Date) {
  const isExpired = lt(table.createdAt, cutoff);
  const batch = db
    .select({ id: table.id })
    .from(table as PgTable)
    .where(isExpired)
    .orderBy(asc(table.id))
    .limit(SWEEP_BATCH_SIZE);
  return (
    db
      .delete(table)
      // `ARRAY(…)` chooses the batch once. `IN (…)` is a join, which Postgres may run by choosing the
      // batch again for each row, when its statistics date from an empty table.
      // The age again: a row moved to now since the batch was chosen stays.
      .where(and(sql`${table.id} = ANY(ARRAY${batch})`, isExpired))
      .returning({ id: table.id })
  );
}

/**
 * Returns how many rows it deleted, one autocommitted batch at a time. Neither swept table has an
 * index that leads on `created_at`: the last batch reads the whole table, once a day.
 */
export async function sweepExpiredRows(
  table: SweptTable,
  retentionDays: number,
  stop?: AbortSignal,
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  let deleted = 0;
  let batch: number;
  do {
    batch = (await deleteExpiredBatch(table, cutoff)).length;
    deleted += batch;
  } while (batch === SWEEP_BATCH_SIZE && !stop?.aborted);
  return deleted;
}
