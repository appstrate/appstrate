// SPDX-License-Identifier: Apache-2.0

/**
 * Planner statistics of the embedded database (Tier 0). A PostgreSQL server's autovacuum runs
 * ANALYZE by itself; PGlite has no background process. Without statistics the planner takes every
 * table for a near-empty one and nests loops over it, and a slow query holds the whole process.
 */

import type { PGlite } from "@electric-sql/pglite";
import type { PeriodicJob } from "./periodic-job.ts";

/**
 * Autovacuum's rule, with the server's own settings. The change counters start from zero each time
 * the database is opened, so a table not analyzed since is taken as changed.
 */
const CHANGED_TABLES = `
  SELECT s.relid::regclass::text AS name
  FROM pg_stat_user_tables s
  JOIN pg_class c ON c.oid = s.relid
  WHERE s.last_analyze IS NULL
     OR s.n_mod_since_analyze > current_setting('autovacuum_analyze_threshold')::float8
        + current_setting('autovacuum_analyze_scale_factor')::float8 * greatest(c.reltuples, 0)
  ORDER BY name`;

/** Analyzes the tables that changed enough since their last ANALYZE, and returns their names. */
export async function analyzeChangedTables(pg: PGlite): Promise<string[]> {
  // A session publishes its counters at most once a second: the read below needs them all.
  await pg.query("SELECT pg_stat_force_next_flush()");
  const { rows } = await pg.query<{ name: string }>(CHANGED_TABLES);
  const tables = rows.map((row) => row.name);
  if (tables.length > 0) await pg.exec(`ANALYZE ${tables.join(", ")}`);
  return tables;
}

export const pgliteStatisticsJob = (pg: PGlite): PeriodicJob => ({
  name: "pglite-statistics",
  everyMs: 60_000, // autovacuum_naptime's default
  runAtStart: true,
  run: () => analyzeChangedTables(pg),
});
