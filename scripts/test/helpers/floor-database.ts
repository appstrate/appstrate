// SPDX-License-Identifier: Apache-2.0

/**
 * Run a one-off data script (`scripts/migration/00NN-*.ts`) on the schema it is written for, not on
 * the current schema the test database holds: the journal through the `through` tag the test
 * names, which for a script run before a release's migrations is the previous release's last one.
 * Databases are migrated by the platform's own migrators, on a migration folder holding the journal
 * through a tag, as a release's image holds it. The script runs as an operator runs it, a process
 * on a `PGLITE_DATA_DIR` or a `DATABASE_URL`.
 */

import { afterEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { CORE_MIGRATIONS_FOLDER } from "@appstrate/db/core-migrations";
import { applyCorePGliteMigrations } from "../../../apps/api/src/lib/pglite-migrate.ts";

/** A temp-directory factory whose directories are removed after each test. */
export function useTempDirs(): (prefix: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

interface Journal {
  entries: { tag: string }[];
}

/** A migration folder in `dir` holding the core journal through `through`, its files linked. */
async function journalFolder(through: string, dir: string): Promise<string> {
  const journal = (await Bun.file(
    join(CORE_MIGRATIONS_FOLDER, "meta/_journal.json"),
  ).json()) as Journal;
  const end = journal.entries.findIndex((e) => e.tag === through);
  if (end < 0) throw new Error(`journal has no entry tagged ${through}`);
  const entries = journal.entries.slice(0, end + 1);
  mkdirSync(join(dir, "meta"), { recursive: true });
  await Bun.write(join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) {
    symlinkSync(join(CORE_MIGRATIONS_FOLDER, `${tag}.sql`), join(dir, `${tag}.sql`));
  }
  return dir;
}

async function withJournalFolder<T>(through: string, run: (dir: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "journal-"));
  try {
    return await run(await journalFolder(through, dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Embedded databases migrated through a tag by the boot's migrator, built once per process. */
const embeddedDumps = new Map<string, Promise<Blob>>();
function embeddedDump(through: string): Promise<Blob> {
  let dump = embeddedDumps.get(through);
  if (!dump) {
    dump = withJournalFolder(through, async (dir) => {
      const pg = new PGlite();
      try {
        await applyCorePGliteMigrations(dir, pg);
        return await pg.dumpDataDir("none");
      } finally {
        await pg.close();
      }
    });
    embeddedDumps.set(through, dump);
  }
  return dump;
}

/**
 * An embedded data directory migrated through `through` by `applyCorePGliteMigrations` (its
 * ledger included) holding `fixture` (SQL), after `prepare` if given. Returns the directory,
 * closed and ready for the script.
 */
export async function floorDataDir(options: {
  through: string;
  fixture: string;
  dir: string;
  prepare?: (pg: PGlite) => Promise<void>;
}): Promise<string> {
  const pg = new PGlite(options.dir, { loadDataDir: await embeddedDump(options.through) });
  try {
    await pg.exec(options.fixture);
    await options.prepare?.(pg);
    return options.dir;
  } finally {
    await pg.close();
  }
}

/** Migrate the embedded `dataDir` through `through` as the boot does (`applyCorePGliteMigrations`). */
export async function migrateEmbedded(dataDir: string, through: string): Promise<void> {
  await withJournalFolder(through, (dir) =>
    inspectDataDir(dataDir, (pg) => applyCorePGliteMigrations(dir, pg)),
  );
}

/** Migrate the embedded `dataDir` through the whole chain: what today's code reads. */
export function migrateEmbeddedToHead(dataDir: string): Promise<void> {
  return inspectDataDir(dataDir, (pg) => applyCorePGliteMigrations(CORE_MIGRATIONS_FOLDER, pg));
}

/** Migrate the PostgreSQL database at `url` through `through` as the boot does (drizzle's migrator). */
export async function migratePostgres(url: string, through: string): Promise<void> {
  const db = drizzle({ connection: { url, max: 1, onnotice: () => {} } });
  try {
    await withJournalFolder(through, (dir) => migrate(db, { migrationsFolder: dir }));
  } finally {
    await db.$client.end();
  }
}

/** The database a script runs on, as its operator names it. */
type ScriptDatabase = { PGLITE_DATA_DIR: string } | { DATABASE_URL: string };

/** Run `script` on `database` as an operator does; its stdout lines. Asserts its exit code. */
export function runMigrationScript(
  script: string,
  database: ScriptDatabase,
  options: { apply: boolean; cwd: string; exitCode?: number },
): string[] {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR"),
  );
  // `cwd` holds no `.env`, so Bun loads none into the script.
  const proc = Bun.spawnSync(["bun", script, ...(options.apply ? ["--apply"] : [])], {
    cwd: options.cwd,
    env: { ...env, ...database },
  });
  const lines = proc.stdout.toString().trimEnd().split("\n");
  expect({ exitCode: proc.exitCode, lines }).toMatchObject({ exitCode: options.exitCode ?? 0 });
  return lines;
}

export async function inspectDataDir<T>(
  dataDir: string,
  read: (pg: PGlite) => Promise<T>,
): Promise<T> {
  const pg = new PGlite(dataDir);
  try {
    return await read(pg);
  } finally {
    await pg.close();
  }
}

export const rows = async <R>(pg: PGlite, query: string) => (await pg.query<R>(query)).rows;
