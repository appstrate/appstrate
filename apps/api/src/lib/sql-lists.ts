// SPDX-License-Identifier: Apache-2.0

import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/** `column` is one of `ids`: one bind parameter, whatever their number (`inArray` spends one each). */
export function inIds(column: PgColumn, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT e::${sql.raw(column.getSQLType())}
    FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS e)`;
}

/** Rows per statement where each one costs bind parameters. */
const CHUNK = 1000;

export function* chunks<T>(rows: readonly T[]): Generator<T[]> {
  for (let start = 0; start < rows.length; start += CHUNK) yield rows.slice(start, start + CHUNK);
}
