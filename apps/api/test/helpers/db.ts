// SPDX-License-Identifier: Apache-2.0

/**
 * Test database helpers.
 *
 * Provides a Drizzle db instance connected to the test database
 * and helpers for cleaning up between tests.
 */
import { spyOn } from "bun:test";
import { db, closeDb, getPGliteClient } from "@appstrate/db/client";
import { sql } from "drizzle-orm";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withDeadlockRetry } from "./deadlock-retry.ts";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { drainAudits } from "../../src/services/audit.ts";

export { db, closeDb };

/** Count SQL reads on the embedded driver for a single completed request. */
export async function countTestSelects(action: () => Promise<unknown>, pattern = /^select/i) {
  const client = getPGliteClient();
  if (!client) throw new Error("SQL counts require the embedded test database");
  const query = spyOn(client, "query");
  try {
    await action();
    return query.mock.calls.filter(([sql]) => pattern.test(sql)).length;
  } finally {
    query.mockRestore();
  }
}

/**
 * Reset the filesystem storage namespace between tests (tier0 / FS mode).
 *
 * tier0 points `FS_STORAGE_PATH` at one per-process temp dir shared by every
 * test FILE (see `test/setup/preload.ts`). `truncateAll` resets the DB but the
 * storage bucket files (`<bucket>/<pkg>/<version>.afps`, run workspaces, …)
 * persisted across files — so a stale artifact uploaded by file A under a
 * fixed package id (e.g. `@mcporg/local-server`) leaked into file B that
 * reused the same id, making whole-suite runs flaky in a way isolated runs
 * never showed. Wiping the storage root's contents alongside the DB delete
 * makes storage isolation match DB isolation.
 *
 * No-op when S3 storage is configured (tier3 / MinIO) — there is no FS path to
 * clear, and the bucket lifecycle is owned by Docker Compose, not the test
 * harness. Best-effort: a teardown failure must never mask the test outcome.
 */
function resetFsStorage(): void {
  if (process.env.S3_BUCKET) return; // S3 mode — not filesystem-backed.
  const root = process.env.FS_STORAGE_PATH;
  if (!root) return;
  try {
    // Remove the bucket subtrees but keep the root dir itself (the storage
    // adapter recreates bucket dirs lazily on the next upload).
    for (const entry of readdirSync(root)) {
      rmSync(join(root, entry), { recursive: true, force: true });
    }
  } catch {
    // Root may not exist yet (no upload happened) — nothing to clear.
  }
}

/**
 * Core table names in dependency-safe order (children first, parents last).
 * Uses DELETE (not TRUNCATE) to avoid AccessExclusiveLock deadlocks with
 * fire-and-forget queries from middleware (e.g., ensureDefaultProfile).
 *
 * Module-owned tables are NOT listed here — each module extends the truncation
 * list via registerTruncationTables() from its own test preload, so core tests
 * running alone touch only core tables.
 */
const CORE_TABLES = [
  // Leaf tables (no dependents). `files` references runs / organizations /
  // spaces / chat_sessions (all ON DELETE CASCADE), so it must be deleted
  // BEFORE any of them — placed first to guarantee that ordering.
  "files",
  // Standalone outbox table (no FKs) — deletion jobs must not leak between tests.
  "storage_deletion_jobs",
  // Leaf tables (no dependents)
  "notifications",
  "run_reads",
  "audit_events",
  // Journal with no FKs, like `audit_events`: nothing cascades into it.
  "connection_calls",
  "llm_usage",
  "run_logs",
  // Owned by a run or a chat session (both ON DELETE CASCADE): deleted before either.
  "transcript_entries",
  // Chat tables (core schema, consumed by @appstrate/module-chat).
  // Children first: chat_messages → chat_sessions → (organizations, user).
  "chat_messages",
  "chat_sessions",
  "package_persistence",
  "package_version_dependencies",
  "package_dist_tags",
  // A package's placement and its organization-level settings. They cascade
  // from `packages` and `spaces` / `organizations`, so the order below would
  // clean them anyway — they are named because a table this list does not name
  // is a table whose isolation nobody checked.
  // `package_shares` is read only by script 0048 and its boot guard.
  "package_shares",
  "space_packages",
  "org_package_offers",
  "org_package_settings",
  // Tool snapshots, approvals and blocks cascade from packages / spaces (the snapshots also from
  // connections), so they go before all three.
  "integration_tool_snapshots",
  "integration_tool_approvals",
  "integration_tool_blocks",
  "connection_request_recipients",
  "connection_requests",
  "integration_scope_sets",
  "integration_connections",
  "integration_oauth_clients",
  "package_schedules",
  "org_models",
  "model_provider_credentials",
  "model_configs",
  "org_proxies",
  "org_invitations",
  // Space membership: rows first, then the custom bundles they may reference
  // (`custom_role_id` is ON DELETE RESTRICT, so the order is load-bearing).
  // `organizations.personal_space_role_id` also references a bundle with ON DELETE RESTRICT,
  // and organizations are deleted after it: TRUNCATE_PREAMBLE clears that reference first.
  "space_members",
  "space_roles",
  // Mid-level tables
  "runs",
  "package_versions",
  "api_keys",
  "end_users",
  // Core tables
  "packages",
  "spaces",
  "org_members",
  "organizations",
  "profiles",
  "verification",
  "account",
  '"session"', // quoted — PostgreSQL reserved word
  '"user"', // quoted — PostgreSQL reserved word
] as const;

const extraTables: string[] = [];

/**
 * Register additional (module-owned) tables to include in truncateAll().
 * Module test preloads call this with their tables ordered children-first.
 * Called at preload time before any test runs.
 */
export function registerTruncationTables(tables: readonly string[]): void {
  extraTables.push(...tables);
  cachedTruncateSql = null; // invalidate — rebuilt on next truncateAll()
}

/** Cached DO-block SQL — rebuilt lazily after registerTruncationTables(). */
let cachedTruncateSql: string | null = null;

/**
 * Run before the DELETEs: an org's custom personal-space default points from `organizations`
 * (deleted last) to `space_roles` (deleted earlier) under ON DELETE RESTRICT.
 */
const TRUNCATE_PREAMBLE =
  "UPDATE organizations SET personal_space_role_id = NULL WHERE personal_space_role_id IS NOT NULL;";

function buildTruncateSql(): string {
  const deletes = [...extraTables, ...CORE_TABLES]
    .map((table) => `DELETE FROM ${table};`)
    .join("\n");
  return `DO $$ BEGIN\n${TRUNCATE_PREAMBLE}\n${deletes}\nEND $$;`;
}

/**
 * Delete all rows from all tables in the test database.
 *
 * All DELETEs are wrapped in a single plpgsql `DO $$ ... $$` block — one
 * statement, one network roundtrip (vs ~26 sequential roundtrips before),
 * which matters since this runs in beforeEach across the whole suite.
 * A DO block executes atomically within a single implicit transaction, so
 * every DELETE observes the same snapshot. This closes the window in which
 * a previous test's fire-and-forget async work (e.g.
 * `executeAgentInBackground` from the inline-run route writing to
 * `runs`/`run_logs`) could insert a new row between two DELETEs and
 * trigger a FK violation — a concrete source of flaky
 * "organizations_created_by_user_id_fk" / "profiles_pkey" errors we've
 * seen when the harness is under load.
 *
 * Uses DELETE (not TRUNCATE) to avoid AccessExclusiveLock deadlocks with
 * fire-and-forget queries from middleware (e.g., ensureDefaultProfile).
 * Order is children → parents (module tables first, since they reference
 * core tables).
 *
 * The single transaction narrows the FK-violation race but does not remove
 * the concurrency: a background transaction inserting a child row takes a
 * KEY SHARE lock on its parent `organizations` row while this block is
 * deleting that same row — a lock cycle Postgres breaks with a 40P01
 * deadlock at `deadlock_timeout` (issue #883, observed as one random red
 * test at ~1005ms under load). The race is a harness artifact (unawaited
 * fire-and-forget work), so the deadlock class is retried a couple of times
 * via {@link withDeadlockRetry}; each retry is surfaced with a warning so
 * the signal stays countable. Any other error still fails immediately.
 *
 * Also resets the filesystem storage namespace (tier0 / FS mode) so storage
 * isolation between test files matches DB isolation — see {@link resetFsStorage}.
 *
 * Call this in beforeEach() for full test isolation.
 */
export async function truncateAll(): Promise<void> {
  // Work tracked off the response path (audits, notification fan-out) lands in the next test's
  // database, or fails on rows already deleted, if it is not flushed first.
  const drain = await drainAudits(5_000);
  if (!drain.drained) {
    throw new Error(
      `truncateAll: ${drain.pending} tracked audit/notification write(s) still pending after 5s; truncating now would let them land in the next test's database`,
    );
  }
  const truncateSql = (cachedTruncateSql ??= buildTruncateSql());
  await withDeadlockRetry(() => db.execute(sql.raw(truncateSql)), {
    onRetry: (err, attempt) => {
      // Drizzle's wrapper message embeds the whole DO block — the driver
      // error underneath ("deadlock detected") is the useful line.
      const root = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      const message = root instanceof Error ? root.message : String(root);
      const code = (root as { code?: unknown } | null)?.code;
      // Keep the SQLSTATE count greppable in suite output (issue #883).
      console.warn(
        `[truncateAll] transient lock conflict (attempt ${attempt}), retrying: ${message}${typeof code === "string" ? ` [${code}]` : ""}`,
      );
    },
  });
  resetFsStorage();
  // Process-local read-through caches keyed on rows that no longer exist must
  // reset with the rows, or a test reusing an id would read the previous
  // test's api_version pin for up to the TTL.
  clearAllCachesLocally();
}
