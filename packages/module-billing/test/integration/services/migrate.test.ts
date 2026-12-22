// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, afterAll, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { migrateBillingDb, getBillingDb } from "../../../src/db.ts";
import * as schema from "../../../drizzle/schema.ts";
import EE_TABLES from "../../tables.ts";

/**
 * The migrator now writes into the PLATFORM database, so this file works on a
 * throwaway one of its own: it drops the module's tables and the `drizzle`
 * schema to force a replay, which against `appstrate_test` would take the live
 * `ee_*` tables and the platform's own `__drizzle_migrations` with it.
 *
 * A throwaway SCHEMA would not do. `migrateBillingDb` pins its journal to
 * `drizzle.ee_migrations` (`migrationsSchema` defaults to `drizzle`), which no
 * `search_path` moves — the replay would find that journal already applied, and
 * a crash mid-file would leave the live database's journal emptied while its
 * tables stood. A database to itself is the only thing that isolates both.
 */
const THROWAWAY_DB = `ee_mig_${Math.random().toString(36).slice(2, 10)}`;

function databaseUrl(name: string): string {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

const THROWAWAY_URL = databaseUrl(THROWAWAY_DB);

let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
  admin = postgres(databaseUrl("postgres"), { max: 1 });
  await admin.unsafe(`CREATE DATABASE ${THROWAWAY_DB}`);
  client = postgres(THROWAWAY_URL, { max: 1 });
  db = drizzle(client, { schema });
});

afterAll(async () => {
  await client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${THROWAWAY_DB}`);
  await admin.end();
});

const MIGRATIONS_DIR = resolve(import.meta.dir, "../../../drizzle/migrations");
const JOURNAL_TAGS = (
  JSON.parse(readFileSync(resolve(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  }
).entries.map((entry) => entry.tag);

async function resetToBlankSlate(): Promise<void> {
  const tables = EE_TABLES.join(", ");
  await db.execute(sql.raw(`DROP TABLE IF EXISTS ${tables} CASCADE`));
  await db.execute(sql.raw("DROP SCHEMA IF EXISTS drizzle CASCADE"));
}

describe("migrateBillingDb", () => {
  it("serializes two concurrent migrations on a FRESH schema without crashing", async () => {
    // Reset to a pre-migration state so the two runs actually RACE to create the
    // schema (the advisory lock is what's under test). Drop the module's tables
    // AND the drizzle journal so the migrator believes nothing is applied.
    await resetToBlankSlate();

    // Without the pg_advisory_lock one of these would crash with
    // "relation already exists"; with it they serialize (loser no-ops).
    await expect(
      Promise.all([migrateBillingDb(THROWAWAY_URL), migrateBillingDb(THROWAWAY_URL)]),
    ).resolves.toBeArray();

    // Schema is back and usable (table exists, empty).
    const [countRow] = await db.execute<{ count: number }>(
      sql.raw("SELECT count(*)::int AS count FROM ee_billing_accounts"),
    );
    expect(countRow?.count).toBe(0);
  });

  it("holds an llm_usage id past the int4 ceiling in every column that stores one", async () => {
    await migrateBillingDb(THROWAWAY_URL);

    const columns = await db.execute(
      sql.raw(
        `SELECT table_name || '.' || column_name AS col, data_type FROM information_schema.columns
         WHERE (table_name, column_name) IN (('ee_billed_llm_usage', 'llm_usage_id'),
           ('ee_billing_cursor', 'last_llm_usage_id'), ('ee_billing_cursor', 'floor_id'))
         ORDER BY 1`,
      ),
    );
    expect([...columns]).toEqual([
      { col: "ee_billed_llm_usage.llm_usage_id", data_type: "bigint" },
      { col: "ee_billing_cursor.floor_id", data_type: "bigint" },
      { col: "ee_billing_cursor.last_llm_usage_id", data_type: "bigint" },
    ]);

    // Past the int4 ceiling, as the platform's `llm_usage.id` can now be.
    await db.execute(sql.raw(`INSERT INTO ee_billed_llm_usage (llm_usage_id) VALUES (3000000000)`));
  });
});

// The proof of the header's claim, held where a future edit that re-points this
// file at `appstrate_test` would trip over it.
describe("isolation from the platform test database", () => {
  it("leaves the live ee_* tables and their journal standing", async () => {
    const live = getBillingDb();
    const [tables] = await live.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname LIKE 'ee\\_%'
    `);
    expect(tables?.count).toBe(EE_TABLES.length);

    const [applied] = await live.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM drizzle.ee_migrations
    `);
    expect(applied?.count).toBe(JOURNAL_TAGS.length);
  });
});
