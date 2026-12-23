// SPDX-License-Identifier: Apache-2.0

/**
 * Fold every core migration up to the upgrade floor into one baseline file.
 *
 *   DATABASE_URL=postgres://… bun run db:squash v1.0.0-beta.75
 *
 * The argument is the release tag the floor rises to; its last migration is where the fold stops.
 * `DATABASE_URL` names a Postgres 16 server where the role may create databases: the command works
 * in throwaway ones it drops, and never opens the database the URL names beyond that. `pg_dump` 16
 * or later must be in the PATH.
 *
 * The baseline keeps the NAME and the journal DATE of the floor migration, because the two runners
 * skip an applied migration differently: drizzle's by date (`core-migrations.ts`), the embedded one
 * by name (`apps/api/src/lib/pglite-migrate.ts`). It comes from `pg_dump`, not from `drizzle-kit`,
 * whose snapshots hold neither the triggers nor the column list of an `ON DELETE SET NULL (…)`.
 *
 * Nothing is written to `packages/db/drizzle/` until the new tree has passed on real databases:
 * a fresh install and an upgrade from the floor release both end on the schema of the current
 * chain, and a database below the floor is refused.
 */

import { $, SQL } from "bun";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CORE_MIGRATIONS_FOLDER, applyCoreMigrations } from "../packages/db/src/core-migrations.ts";
import { snapshotNameForIdx, type DrizzleJournal } from "./lib/drizzle-snapshots.ts";

const ROOT = resolve(import.meta.dir, "..");
const TREE = "packages/db/drizzle";
const BREAKPOINT = "--> statement-breakpoint";
const MAX_OBJECTS_LISTED = 20;

/** Session settings `pg_dump` opens with; `search_path` left empty would break what runs next. */
const DUMP_SETTINGS =
  /^(?:SET (?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security|default_tablespace|default_table_access_method) = [^;\n]*;|SELECT pg_catalog\.set_config\('search_path', '', false\);|\\(?:un)?restrict \S+)$/gm;
/**
 * A stamp Postgres 16.16 keeps on every column, different in every database. Its own `pg_dump`
 * leaves it out, older clients and other majors print it.
 */
const COLUMN_STAMPS = /^ALTER TABLE ONLY \S+ ALTER COLUMN \S+ SET \(pg_attver=\d+\);\n?/gm;
/** The comment `pg_dump` puts above each object. */
const OBJECT_HEADER = /^--\n-- Name: .*\n--\n/m;
const DUMP_BANNER = /^--\n-- PostgreSQL database dump(?: complete)?\n--\n/gm;

/** The objects of a `pg_dump --schema-only`, one SQL text each, in dependency order. */
export function dumpObjects(dump: string): string[] {
  const [preamble = "", ...objects] = dump
    .replace(DUMP_BANNER, "")
    .replace(DUMP_SETTINGS, "")
    .replace(COLUMN_STAMPS, "")
    .split(OBJECT_HEADER)
    .map((text) => text.trim());
  const unread = preamble
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("-- Dumped "));
  if (unread.length > 0) {
    throw new Error(`pg_dump opens with lines this script does not know:\n${unread.join("\n")}`);
  }
  return objects.filter((text) => text !== "");
}

/** What a database holds of `expected` and not, whatever the order. */
export function diffObjects(
  expected: string[],
  actual: string[],
): { missing: string[]; extra: string[] } {
  const [want, have] = [new Set(expected), new Set(actual)];
  return {
    missing: expected.filter((text) => !have.has(text)),
    extra: actual.filter((text) => !want.has(text)),
  };
}

export function baselineSql(release: string, objects: string[]): string {
  const refusal = `DO $$
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL THEN
    RAISE EXCEPTION 'this database is below the upgrade floor ${release}: upgrade it to ${release} and run the data scripts of that release first';
  END IF;
END $$;`;
  return (
    `-- The schema at the upgrade floor ${release}, written by \`bun run db:squash\`: every migration up
-- to this one, folded. A database at the floor or above has applied this name and date, and skips
-- it. Only an empty database runs it; one below the floor is refused, with nothing applied.
` +
    [refusal, ...objects].join(`\n${BREAKPOINT}\n`) +
    "\n"
  );
}

export interface SquashPlan {
  floor: DrizzleJournal["entries"][number];
  /** Entries the baseline replaces, the floor's own not included. */
  folded: DrizzleJournal["entries"];
  /** The new journal's entries: the floor, then everything after it. */
  kept: DrizzleJournal["entries"];
}

/** Where `release` cuts `current`, both read as drizzle journals. */
export function planSquash(current: DrizzleJournal, release: DrizzleJournal): SquashPlan {
  const last = release.entries.at(-1);
  if (!last) throw new Error("the release has no migration");
  const at = current.entries.findIndex((entry) => entry.tag === last.tag);
  const floor = current.entries[at];
  if (!floor) throw new Error(`the journal has no entry ${last.tag}, the release's last migration`);
  if (floor.when !== last.when) {
    throw new Error(`${floor.tag} is dated ${floor.when} here and ${last.when} in the release`);
  }
  if (at === 0) throw new Error(`the journal already starts at ${floor.tag}: nothing to fold`);
  return { floor, folded: current.entries.slice(0, at), kept: current.entries.slice(at) };
}

const readJournal = (folder: string): Promise<DrizzleJournal> =>
  Bun.file(join(folder, "meta/_journal.json")).json();

const writeJournal = (folder: string, journal: DrizzleJournal): Promise<number> =>
  Bun.write(join(folder, "meta/_journal.json"), JSON.stringify(journal, null, 2) + "\n");

/** A copy of the migration tree `from` whose journal stops after `count` entries. */
async function truncatedTree(from: string, to: string, count: number): Promise<string> {
  await cp(from, to, { recursive: true });
  const journal = await readJournal(to);
  await writeJournal(to, { ...journal, entries: journal.entries.slice(0, count) });
  return to;
}

/** Turn the migration tree `folder` into the squashed one, in place. */
export async function rewriteTree(
  folder: string,
  plan: SquashPlan,
  baseline: string,
): Promise<void> {
  for (const { idx, tag } of plan.folded) {
    await rm(join(folder, `${tag}.sql`));
    await rm(join(folder, "meta", snapshotNameForIdx(idx)), { force: true });
  }
  await Bun.write(join(folder, `${plan.floor.tag}.sql`), baseline);
  await writeJournal(folder, { ...(await readJournal(folder)), entries: plan.kept });
}

/** Throwaway databases on the server of `url`. */
class Databases {
  readonly #admin: SQL;
  readonly #created: string[] = [];
  readonly #prefix = `db_squash_${crypto.randomUUID().slice(0, 8)}`;

  constructor(readonly url: string) {
    this.#admin = new SQL(url, { max: 1 });
  }

  async assertPostgres16(): Promise<void> {
    const [row]: { server_version: string }[] = await this.#admin.unsafe("SHOW server_version");
    if (row?.server_version.split(".")[0] !== "16") {
      throw new Error(`the server is Postgres ${row?.server_version}, production runs 16`);
    }
  }

  async create(label: string): Promise<string> {
    const name = `${this.#prefix}_${label}`;
    await this.#admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
    this.#created.push(name);
    const url = new URL(this.url);
    url.pathname = `/${name}`;
    return url.href;
  }

  async drop(): Promise<void> {
    for (const name of this.#created) {
      await this.#admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await this.#admin.close();
  }
}

/** Everything the migrations built, the runner's own `drizzle` schema left out. */
async function dumpSchema(url: string): Promise<string[]> {
  // The URL travels in the environment: an argument would show its password in `ps`.
  const { username, password, hostname, port, pathname, searchParams } = new URL(url);
  const env = {
    ...process.env,
    PGHOST: hostname,
    PGPORT: port || "5432",
    PGUSER: decodeURIComponent(username),
    PGPASSWORD: decodeURIComponent(password),
    PGDATABASE: pathname.slice(1),
    PGSSLMODE: searchParams.get("sslmode") ?? "prefer",
  };
  const dump = await $`pg_dump --schema-only --no-owner --no-privileges --exclude-schema=drizzle`
    .env(env)
    .quiet();
  return dumpObjects(dump.stdout.toString());
}

/** A schema-only baseline would lose rows a migration inserts on an empty database. */
async function assertNoRows(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const tables: { name: string }[] = await sql.unsafe(
      "SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public'",
    );
    for (const { name } of tables) {
      const [row]: { filled: boolean }[] = await sql.unsafe(
        `SELECT EXISTS (SELECT 1 FROM public.${name}) AS filled`,
      );
      if (row?.filled) throw new Error(`the migrations insert rows in ${name}, a baseline cannot`);
    }
  } finally {
    await sql.close();
  }
}

function assertSameSchema(label: string, expected: string[], actual: string[]): void {
  const { missing, extra } = diffObjects(expected, actual);
  if (missing.length + extra.length === 0) {
    console.log(`✓ ${label}: ${actual.length} objects, identical to the current chain`);
    return;
  }
  const listed = [...missing.map((t) => `- ${t}`), ...extra.map((t) => `+ ${t}`)];
  throw new Error(
    `${label}: ${missing.length} object(s) missing, ${extra.length} unexpected\n` +
      listed.slice(0, MAX_OBJECTS_LISTED).join("\n"),
  );
}

async function assertRefused(url: string, folder: string): Promise<void> {
  try {
    await applyCoreMigrations(url, folder);
  } catch (error) {
    // The cause is what Postgres raised; the message quotes the statement, refusal text included.
    const raised = String(error instanceof Error ? error.cause : error);
    if (raised.includes("below the upgrade floor")) {
      console.log("✓ database below the floor: refused");
      return;
    }
    throw new Error(`database below the floor: failed on something else\n${raised}`, {
      cause: error,
    });
  }
  throw new Error("database below the floor: the new tree applied to it");
}

async function squash(release: string, databaseUrl: string): Promise<void> {
  if ((await $`git status --porcelain -- ${TREE}`.cwd(ROOT).text()) !== "") {
    throw new Error(`${TREE} has uncommitted changes: commit them first`);
  }
  const work = await mkdtemp(join(tmpdir(), "db-squash-"));
  const databases = new Databases(databaseUrl);
  try {
    await databases.assertPostgres16();
    await $`git archive --output=${join(work, "release.tar")} ${release} ${TREE}`.cwd(ROOT).quiet();
    await mkdir(join(work, "release"));
    await $`tar -xf ${join(work, "release.tar")} -C ${join(work, "release")}`.quiet();
    const releaseTree = join(work, "release", TREE);

    const plan = planSquash(
      await readJournal(CORE_MIGRATIONS_FOLDER),
      await readJournal(releaseTree),
    );
    const { floor, folded } = plan;
    console.log(`Folding ${folded.length + 1} migrations into ${floor.tag} (${release})`);

    const throughFloor = await truncatedTree(
      CORE_MIGRATIONS_FOLDER,
      join(work, "floor"),
      folded.length + 1,
    );
    const chain = await databases.create("chain");
    await applyCoreMigrations(chain, throughFloor);
    await assertNoRows(chain);
    const baseline = baselineSql(release, await dumpSchema(chain));
    await applyCoreMigrations(chain);
    const expected = await dumpSchema(chain);

    const squashed = join(work, "squashed");
    await cp(CORE_MIGRATIONS_FOLDER, squashed, { recursive: true });
    await rewriteTree(squashed, plan, baseline);

    const beforeFloor = await truncatedTree(
      CORE_MIGRATIONS_FOLDER,
      join(work, "before-floor"),
      folded.length,
    );
    const fresh = await databases.create("fresh");
    const upgraded = await databases.create("upgraded");
    const below = await databases.create("below");
    const rehearsals = await Promise.allSettled([
      (async () => {
        await applyCoreMigrations(fresh, squashed);
        assertSameSchema("fresh install", expected, await dumpSchema(fresh));
      })(),
      (async () => {
        await applyCoreMigrations(upgraded, releaseTree);
        await applyCoreMigrations(upgraded, squashed);
        assertSameSchema(`upgrade from ${release}`, expected, await dumpSchema(upgraded));
      })(),
      (async () => {
        await applyCoreMigrations(below, beforeFloor);
        await assertRefused(below, squashed);
      })(),
    ]);
    const failures = rehearsals.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
    if (failures.length > 0) throw new Error(failures.join("\n\n"));

    await rewriteTree(CORE_MIGRATIONS_FOLDER, plan, baseline);
    console.log(
      `\n${TREE} rewritten: ${(await readdir(CORE_MIGRATIONS_FOLDER)).length - 1} migrations left`,
    );
    await listReferences(folded.map((entry) => entry.tag));
  } finally {
    await databases.drop();
    await rm(work, { recursive: true, force: true });
  }
}

/** The changelog is history; the billing journal is its own tree and has a `0000_init` too. */
const EXCLUDED = [":!CHANGELOG.md", ":!packages/module-billing/drizzle"];

/** Files that still name a migration that is gone: tests, gate lists, comments. */
async function listReferences(tags: string[]): Promise<void> {
  const patterns = tags.flatMap((tag) => ["-e", tag]);
  const found = await $`git grep -lF ${patterns} -- . ${EXCLUDED}`.cwd(ROOT).nothrow().text();
  if (found === "") return;
  console.log(`\nStill naming a folded migration, to fix in the same change:\n${found.trimEnd()}`);
}

if (import.meta.main) {
  const [release, ...rest] = process.argv.slice(2);
  const url = process.env["DATABASE_URL"];
  if (!release || release.startsWith("-") || rest.length > 0 || !url) {
    console.error("Usage: DATABASE_URL=postgres://… bun run db:squash <release tag of the floor>");
    process.exit(2);
  }
  try {
    await squash(release, url);
  } catch (error) {
    console.error(`✗ db:squash: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`${TREE} was not changed.`);
    process.exit(1);
  }
}
