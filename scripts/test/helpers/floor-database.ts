// SPDX-License-Identifier: Apache-2.0

/**
 * Run a one-off data script (`scripts/migration/00NN-*.ts`) on the schema it ran against: the
 * journal through the last migration of the release that shipped it, not the current schema the
 * test database holds. The script runs as an operator runs it, a process on a `PGLITE_DATA_DIR`.
 */

import { afterEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../../../apps/api/test/helpers/journal.ts";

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

/**
 * A data directory at the journal's `through` tag holding `fixture` (SQL), after `prepare` if
 * given. Returns the directory, closed and ready for the script.
 */
export async function floorDataDir(options: {
  through: string;
  fixture: string;
  dir: string;
  prepare?: (pg: PGlite) => Promise<void>;
}): Promise<string> {
  const pg = await journalPGlite({ through: options.through });
  try {
    await pg.exec(options.fixture);
    await options.prepare?.(pg);
    const seeded = new PGlite(options.dir, { loadDataDir: await pg.dumpDataDir() });
    await seeded.close();
    return options.dir;
  } finally {
    await pg.close();
  }
}

/** Run `script` on `dataDir` as an operator does; its stdout lines. Asserts exit code 0. */
export function runMigrationScript(
  script: string,
  dataDir: string,
  options: { apply: boolean; cwd: string },
): string[] {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR"),
  );
  // `cwd` holds no `.env`, so Bun loads none into the script.
  const proc = Bun.spawnSync(["bun", script, ...(options.apply ? ["--apply"] : [])], {
    cwd: options.cwd,
    env: { ...env, PGLITE_DATA_DIR: dataDir },
  });
  const lines = proc.stdout.toString().trimEnd().split("\n");
  expect({ exitCode: proc.exitCode, lines }).toMatchObject({ exitCode: 0 });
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

/**
 * Run `script` on `dataDir` as an operator does, a failing exit included: its exit code and stdout
 * lines, for a script that refuses to run.
 */
export function runMigrationScriptRefused(
  script: string,
  dataDir: string,
  options: { apply: boolean; cwd: string },
): { exitCode: number | null; lines: string[] } {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR"),
  );
  const proc = Bun.spawnSync(["bun", script, ...(options.apply ? ["--apply"] : [])], {
    cwd: options.cwd,
    env: { ...env, PGLITE_DATA_DIR: dataDir },
  });
  return { exitCode: proc.exitCode, lines: proc.stdout.toString().trimEnd().split("\n") };
}
