// SPDX-License-Identifier: Apache-2.0

import { and, DrizzleQueryError, eq, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { type PgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { organizations, runs } from "@appstrate/db/schema";
import { findCause } from "@appstrate/core/error-cause";
import { getErrorMessage } from "@appstrate/core/errors";
import { notFound } from "./errors.ts";
import { logger } from "./logger.ts";
import type { SpaceScope } from "./scope.ts";

/**
 * Shared helpers for system+DB merge patterns and partial update building.
 *
 * Used by org-models, model-provider-credentials, and any
 * service that merges system-registry entries with database rows.
 */

/**
 * The transaction handle passed to a `db.transaction` callback — the type a
 * function REQUIRING a transaction takes. Exported so no service re-derives it
 * from `db.transaction`: a spelling copied by hand is a spelling that drifts.
 */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The boundary for lists ordered by (timestamp DESC, id DESC) that restart at
 * the head for a missing or unreadable cursor. PostgreSQL timestamps can carry
 * microseconds. Keep that precision when crossing the JS driver boundary.
 */
export async function olderThanTimestampCursor(
  timestamp: PgColumn,
  id: PgColumn,
  cursorId: string | undefined,
  visible: SQL | undefined,
): Promise<SQL | undefined> {
  if (!cursorId) return undefined;
  const [cursor] = await db
    .select({ timestamp: sql<string>`${timestamp}::text` })
    .from(id.table)
    .where(and(eq(id, cursorId), visible))
    .limit(1);
  if (!cursor) return undefined;
  return sql`(${timestamp}, ${id}) < (${cursor.timestamp}::timestamptz, ${cursorId})`;
}

/**
 * For a log and a run's error: a failed query's own message and stack quote its parameters, an
 * entry's text among them, so its cause stands for it.
 */
export const withoutQuery = (err: unknown): unknown =>
  err instanceof DrizzleQueryError ? (err.cause ?? "query failed") : err;

/** The message of {@link withoutQuery}. */
export const writeFailure = (err: unknown): string => getErrorMessage(withoutQuery(err));

/**
 * A Drizzle executor — the root `db`, or a transaction handle a caller already
 * owns. A service function taking one lets its writes join the caller's
 * transaction and commit (or roll back) with it, and defaults to `db` when
 * there is no transaction to join.
 */
export type DbOrTx = typeof db | Tx;

/**
 * Locks the organization row: the one lock that orders writes to the org's owner set and roles,
 * the creation or conversion of its team spaces, all-spaces sharing consent and package offers'
 * reach, so each of these sees the others' committed rows.
 *
 * `"no key update"` (the default) is the reach writers' mode: child inserts take FOR KEY SHARE on
 * this row and must not queue behind it. `"share"` is for transactions that only read the reach
 * (the package doors): they exclude the writers and run alongside one another. A transaction that
 * holds `"share"` never asks for `"no key update"` afterwards: two such transactions would
 * deadlock on the upgrade. `"key share"` is what a child insert takes by itself, for one that must
 * take it before the other rows it references: it waits for the organization's deletion alone.
 */
export async function lockOrganizationRow(
  tx: Tx,
  orgId: string,
  mode: "key share" | "share" | "no key update" = "no key update",
): Promise<void> {
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .for(mode);
  if (!org) throw notFound("Organization not found");
}

/**
 * Send statements of one transaction together, and await them all: one wait for the network, not one
 * each. Its connection runs them in the order given, each on a snapshot of its own, so a lock is held
 * before the next is asked for, and a read sees what the lock before it waited for. Statements, not
 * promises: a function that awaits one sends it when it gets there, maybe after the next.
 */
export function sendTogether<T extends readonly { execute(): Promise<unknown> }[]>(
  ...statements: T
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]["execute"]>> }> {
  return Promise.all(statements.map((statement) => statement.execute())) as never;
}

/**
 * Run `fn` in a transaction: its own on the root `db`, or a SAVEPOINT of the one `executor`
 * already is — so a service that needs its writes atomic stays atomic alone, and joins a
 * caller's transaction (committing or rolling back with it) when handed one. Drizzle's
 * transaction handle nests through the same method; only the union type hides it.
 */
export function inTransaction<T>(executor: DbOrTx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return (executor as typeof db).transaction(fn);
}

// --- Scoped WHERE builder ---

/**
 * Drizzle table shape required by `scopedWhere`: must expose an `orgId`
 * column, and optionally a `spaceId` column for space-scoped tables.
 */
interface OrgScopedTable {
  orgId: AnyColumn;
  spaceId?: AnyColumn;
}

interface ScopedWhereOptions {
  orgId: string | undefined;
  spaceId?: string | undefined;
  /** Additional conditions to AND with the scope (undefined entries are skipped). */
  extra?: (SQL | undefined)[];
}

/**
 * Build a Drizzle `where` expression that scopes a query to an organization
 * (and optionally a space), plus any extra conditions.
 *
 * Undefined values are silently skipped — callers with optional space-scoping
 * can pass `spaceId` conditionally. Returns `undefined` if no
 * conditions remain (rare, but compatible with `.where(cond)` signatures).
 *
 * Examples:
 * ```ts
 * scopedWhere(runs, { orgId })
 * // → eq(runs.orgId, orgId)
 *
 * scopedWhere(runs, { orgId, spaceId })
 * // → and(eq(runs.orgId, orgId), eq(runs.spaceId, spaceId))
 *
 * scopedWhere(runs, { orgId, spaceId, extra: [eq(runs.id, id)] })
 * // → and(eq(runs.orgId, orgId), eq(runs.spaceId, spaceId), eq(runs.id, id))
 * ```
 */
export function scopedWhere(table: OrgScopedTable, opts: ScopedWhereOptions): SQL | undefined {
  const conditions: SQL[] = [];

  if (opts.orgId !== undefined) {
    conditions.push(eq(table.orgId, opts.orgId));
  }

  if (opts.spaceId !== undefined && table.spaceId !== undefined) {
    conditions.push(eq(table.spaceId, opts.spaceId));
  }

  if (opts.extra) {
    for (const cond of opts.extra) {
      if (cond !== undefined) conditions.push(cond);
    }
  }

  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return and(...conditions);
}

/** The run a caller names in a space. An id holding what PostgreSQL refuses (a NUL) names none. */
export function runNamed({ orgId, spaceId }: SpaceScope, id: string): SQL {
  return and(eq(runs.id, toPgSafe(id)), eq(runs.orgId, orgId), eq(runs.spaceId, spaceId))!;
}

// --- UUID shape guard ---

/** RFC 4122 shape. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when `value` is UUID-shaped. Use before comparing a caller-supplied id
 * against a `uuid` column: Postgres raises `22P02 invalid_text_representation`
 * on a non-UUID literal, which would otherwise surface as a 500 instead of a
 * clean "not found". A non-UUID id can never be a row PK, so it's a miss.
 */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * True when `err`, or an error down its `cause` chain, matches. The walk is what makes the
 * predicates below usable: Drizzle wraps the driver error in a `DrizzleQueryError` whose own
 * `code` is undefined, on both the Tier-0 embedded driver (PGlite) and a real server (postgres.js).
 */
function someCause(err: unknown, match: (e: Record<string, unknown>) => boolean): boolean {
  return findCause(err, match) !== undefined;
}

/** True when any error in the `cause` chain carries one of the SQLSTATE codes. */
function hasSqlState(err: unknown, ...codes: string[]): boolean {
  return someCause(err, (e) => typeof e.code === "string" && codes.includes(e.code));
}

/**
 * True when a DB error is Postgres `22P02` (invalid_text_representation) — the
 * class raised when a non-UUID string is compared against a `uuid` column.
 * Falls back to the driver message, which some wrappers surface without a code.
 */
export function isInvalidTextRepresentation(err: unknown): boolean {
  return (
    hasSqlState(err, "22P02") ||
    someCause(
      err,
      (e) =>
        typeof e.message === "string" && e.message.includes("invalid input syntax for type uuid"),
    )
  );
}

/** True when Postgres refused a parameter's value as an unknown time zone (`22023`, which others raise too). */
export function isUnknownTimeZone(err: unknown): boolean {
  return someCause(
    err,
    (e) =>
      e.code === "22023" && typeof e.message === "string" && e.message.startsWith("time zone "),
  );
}

/** True when a DB error is Postgres `23505` (unique_violation). */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  return someCause(
    err,
    (cause) =>
      cause.code === "23505" &&
      (constraint === undefined || (cause.constraint_name ?? cause.constraint) === constraint),
  );
}

/**
 * SQLSTATE of a write refused for the row's own values (class 22, or 23514), else `null`:
 * it fails identically on retry, unlike unique/FK violations, which depend on other rows.
 */
export function rowValueErrorCode(err: unknown): string | null {
  let code: string | null = null;
  someCause(err, (e) => {
    if (typeof e.code !== "string") return false;
    if (!e.code.startsWith("22") && e.code !== "23514") return false;
    code = e.code;
    return true;
  });
  return code;
}

// --- System + DB merge ---

interface MergeSystemAndDbOptions<SystemDef, DbRow extends { id: string }, Out> {
  /** System registry map (id → definition). */
  system: ReadonlyMap<string, SystemDef>;
  /** Database rows for the current org. */
  rows: DbRow[];
  /** Map a system entry to the output type. */
  mapSystem: (id: string, def: SystemDef) => Out;
  /** Map a DB row to the output type. */
  mapRow: (row: DbRow) => Out;
}

/**
 * Merge system-registry entries with org-scoped DB rows.
 *
 * System entries appear first. DB rows whose `id` collides with a system
 * entry are silently skipped (system always wins).
 */
export function mergeSystemAndDb<SystemDef, DbRow extends { id: string }, Out>(
  opts: MergeSystemAndDbOptions<SystemDef, DbRow, Out>,
): Out[] {
  const { system, rows, mapSystem, mapRow } = opts;
  const result: Out[] = [];

  for (const [id, def] of system) {
    result.push(mapSystem(id, def));
  }

  for (const row of rows) {
    if (system.has(row.id)) {
      // A DB row colliding with a system id is dropped (system wins). System
      // ids are slugs and DB ids are UUIDs, so this is near-impossible — log it
      // if it ever happens so the masked row isn't a silent mystery.
      logger.debug("[mergeSystemAndDb] DB row dropped — id collides with a system entry", {
        id: row.id,
      });
      continue;
    }
    result.push(mapRow(row));
  }

  return result;
}

// --- Partial update-set builder ---

/**
 * Build a Drizzle-compatible update set from a partial data object.
 *
 * Always includes `updatedAt: new Date()`. Keys whose value is `undefined`
 * are skipped.
 *
 * `allowedKeys` — the explicit set of columns the caller may update — is
 * mandatory so a caller cannot mass-assign tenant/immutable columns by
 * handing the raw request body straight through (e.g. `{ name, orgId }`
 * silently rewriting `orgId` cross-tenant). List exactly the keys of the
 * route's Zod update schema; never include `id`/`orgId`/`spaceId`/
 * `createdAt`.
 */
export function buildUpdateSet(
  data: Record<string, unknown>,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  const allow = new Set(allowedKeys);
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (!allow.has(key)) continue;
    updates[key] = value;
  }
  return updates;
}
