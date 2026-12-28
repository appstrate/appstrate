// SPDX-License-Identifier: Apache-2.0

/** The planner statistics nothing else computes on the embedded database, over the whole journal. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../../helpers/journal.ts";
import { startPeriodicJob, stopPeriodicJobs } from "../../../src/lib/periodic-job.ts";
import { analyzeChangedTables, pgliteStatisticsJob } from "../../../src/lib/pglite-statistics.ts";

const ORG = "00000000-0000-4000-8000-000000000001";

describe("PGlite statistics", () => {
  let pg: PGlite;

  beforeEach(async () => {
    pg = await journalPGlite();
    await pg.exec(`
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Org', 'org');
      INSERT INTO spaces (id, org_id, name) VALUES ('spc_1', '${ORG}', 'Space');`);
  }, 300_000);

  afterEach(() => pg.close());

  const insertRuns = (count: number) =>
    pg.exec(`INSERT INTO runs (id, org_id, space_id, status)
      SELECT 'run_' || gen_random_uuid(), '${ORG}', 'spc_1', 'success'
      FROM generate_series(1, ${count})`);

  /** How many columns of `runs` the planner knows the values of, and the rows it counts on. */
  const known = async () =>
    (
      await pg.query<{ columns: number; rows: number }>(`
        SELECT (SELECT count(*)::int FROM pg_stats WHERE tablename = 'runs') AS columns,
          (SELECT reltuples::int FROM pg_class WHERE oid = 'runs'::regclass) AS rows`)
    ).rows[0]!;

  it("the job analyzes every table when it starts", async () => {
    await insertRuns(300);
    expect(await known()).toEqual({ columns: 0, rows: -1 });

    await startPeriodicJob(pgliteStatisticsJob(pg));
    await stopPeriodicJobs(10_000);

    const { columns, rows } = await known();
    expect(columns).toBeGreaterThan(0);
    expect(rows).toBe(300);
  });

  it("a later pass analyzes the tables that changed enough, and no other", async () => {
    expect(await analyzeChangedTables(pg)).toContain("runs");
    expect(await analyzeChangedTables(pg)).toEqual([]);

    // Autovacuum's rule: more than 50 changed rows, plus a tenth of the table.
    await insertRuns(50);
    expect(await analyzeChangedTables(pg)).toEqual([]);
    await insertRuns(1);
    expect(await analyzeChangedTables(pg)).toEqual(["runs"]);
    expect((await known()).rows).toBe(51);

    await insertRuns(55);
    expect(await analyzeChangedTables(pg)).toEqual([]);
    await insertRuns(1);
    expect(await analyzeChangedTables(pg)).toEqual(["runs"]);
    expect((await known()).rows).toBe(107);
  });
});
