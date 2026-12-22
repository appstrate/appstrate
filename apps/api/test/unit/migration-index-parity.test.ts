// SPDX-License-Identifier: Apache-2.0

/**
 * Migration replay vs. declared schema — index parity (issue #1182).
 *
 * A Drizzle snapshot is not evidence that any SQL creates what it declares.
 * The two are written by the same `db:generate` invocation and then drift
 * apart silently, because `0000_init.sql` is a SQUASH: a database created
 * BEFORE the squash treats it as history and never runs it, while the snapshot
 * goes on declaring everything the squash introduced. Nothing looks wrong
 * while that is true — the journal is contiguous, `__drizzle_migrations` has
 * no gap, the TS schema and the checked-in SQL agree — and production still
 * turned out to be missing two of the indexes it declared.
 *
 * `scripts/check-index-drift.ts` catches that class against a LIVE database,
 * which means an operator has to point it at production. This file covers the
 * half that can be reached without one: a replay of the journal into a throwaway
 * PGlite must contain every index the latest snapshot declares, so a snapshot
 * that declares an index NO SQL anywhere creates fails at the commit that
 * introduces it.
 *
 * The diff helpers and the `pg_indexes` query are IMPORTED from that script
 * rather than reimplemented: a second copy would be free to disagree with the
 * operator check.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";
import {
  PUBLIC_INDEXES_QUERY,
  declaredIndexes,
  diffIndexes,
} from "../../../../scripts/check-index-drift.ts";
import {
  latestSnapshotName,
  type DrizzleJournal,
  type DrizzleSnapshot,
} from "../../../../scripts/lib/drizzle-snapshots.ts";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../../../../packages/db/drizzle");
const META_DIR = `${MIGRATIONS_DIR}/meta`;

/**
 * Own throwaway database, not the suite's shared PGlite: this file must build
 * its subject from the migrations alone, so it cannot borrow a database whose
 * shape someone else already decided.
 */
let pg: PGlite;

let journal: DrizzleJournal;
let declared: Set<string>;
let actual: Set<string>;

/** Actual index names, read the way the operator check reads them. */
async function readIndexNames(): Promise<Set<string>> {
  const { rows } = await pg.query<{ indexname: string }>(PUBLIC_INDEXES_QUERY);
  return new Set(rows.map((row) => row.indexname));
}

// No timing assertion here on purpose: the suite runs with a 15 s per-test
// timeout (`--timeout`) and bun applies it to hooks, so a replay that ever grows that slow
// (the dump is rebuilt on a cold cache) kills this file outright. A softer
// ceiling of our own could never fire.
beforeAll(async () => {
  journal = await Bun.file(`${META_DIR}/_journal.json`).json();
  const snapshotName = latestSnapshotName(journal);
  const snapshot: DrizzleSnapshot = await Bun.file(`${META_DIR}/${snapshotName}`).json();
  declared = declaredIndexes(snapshot);

  pg = await journalPGlite({ ledger: true });
  actual = await readIndexNames();
});

afterAll(async () => {
  await pg.close();
});

describe("migration replay index parity", () => {
  it("creates every index the latest snapshot declares", () => {
    // `undeclared` is deliberately not asserted: Postgres backs every primary
    // key and unique constraint with an index that lives outside
    // `tables[*].indexes`, so that side is noise, not drift.
    const { missing } = diffIndexes(declared, actual);
    expect(missing).toEqual([]);
    expect(declared.size).toBeGreaterThan(0);
  });

  it("has a .sql file for every journal entry", async () => {
    // Cheap, and it catches the one thing the replay cannot report: a
    // hand-authored journal entry pointing at nothing. The migration runner
    // logs a warning and SKIPS a missing file, so a typo'd tag would leave the
    // parity assertion above passing against an incomplete database.
    //
    // The SNAPSHOT file is deliberately not asserted here: `beforeAll` already
    // reads it with `.json()`, which throws if it is absent, so the suite dies
    // in the hook and an assertion on this line could only ever run in a world
    // where it is already true.
    const missingFiles: string[] = [];
    for (const entry of journal.entries) {
      if (!(await Bun.file(`${MIGRATIONS_DIR}/${entry.tag}.sql`).exists())) {
        missingFiles.push(entry.tag);
      }
    }
    expect(missingFiles).toEqual([]);
  });
});
