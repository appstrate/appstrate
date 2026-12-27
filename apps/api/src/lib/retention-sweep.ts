// SPDX-License-Identifier: Apache-2.0

/** The batched deletion of the daily retention jobs whose window is an age in days. */

import { and, asc, desc, lt, lte } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";

export const SWEEP_BATCH_SIZE = 5_000;

/**
 * Returns how many rows it deleted, one autocommitted batch at a time. Neither swept table has an
 * index that leads on `created_at`: the last batch reads the whole table, once a day.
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
    .limit(SWEEP_BATCH_SIZE)
    .as("expired");
  // A bound on the id, not `id IN (batch)`: that is a join, which the planner runs as a nested loop,
  // quadratic in the batch, while its statistics still describe an almost empty table.
  const lastId = db.select({ id: expired.id }).from(expired).orderBy(desc(expired.id)).limit(1);

  let deleted = 0;
  let batch: number;
  do {
    const rows = await db
      .delete(table)
      // The age again: a recent row under the bound stays, as does one moved to now meanwhile.
      .where(and(lte(table.id, lastId), isExpired))
      .returning({ id: table.id });
    batch = rows.length;
    deleted += batch;
  } while (batch === SWEEP_BATCH_SIZE && !stop?.aborted);
  return deleted;
}
