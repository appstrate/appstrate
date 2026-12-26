// SPDX-License-Identifier: Apache-2.0

/**
 * Unified persistence service — one store covering both agent primitives:
 *
 * - Named pinned slots = `key=<key>`,   `pinned=true`   (single slot per key, upsert)
 *                       — `key='checkpoint'` is the carry-over slot snapshotted
 *                         onto `runs.checkpoint` and surfaced via `run_history`.
 * - Pinned memos        = `key IS NULL`, `pinned=true`   (rendered in prompt)
 * - Archive memos       = `key IS NULL`, `pinned=false`  (recall_memory only)
 *
 * `key`/`pinned` are orthogonal storage attributes; the agent-facing
 * tools (`pin`, `note`) wrap them so external runners never see this
 * column shape.
 *
 * Vocabulary: `actor_type='user'` matches both the `@afps-spec/schema`
 * wire format and the in-process `Actor` type (`@appstrate/connect`).
 * The `PersistenceScope` here narrows `Actor` by adding a `'shared'`
 * variant for space-wide rows; non-shared scopes pass through unchanged.
 */

import { likeContains } from "../../lib/like-pattern.ts";
import { and, asc, count, desc, eq, ilike, isNull, ne, or, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { packagePersistence, runs } from "@appstrate/db/schema";
import type { PackagePersistenceRow } from "@appstrate/db/schema";
import type { Actor } from "../../lib/actor.ts";
import { packagePersistenceContentSchema } from "../../lib/jsonb-schemas.ts";
import { invalidRequest } from "../../lib/errors.ts";
import { assertAssistantWrite, type AgentWriter } from "../assistant/lock.ts";

/**
 * Validate a pinned slot's value against the shared Zod schema (JSON-safe +
 * soft 64 KB cap). Throws `invalidRequest` (400), the error `upsertPinned`
 * raises for a refused value or a full scope, so a caller can tell it from a
 * database failure.
 */
function assertValidContent(value: unknown, label: string): void {
  const parsed = packagePersistenceContentSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalidRequest(`Invalid ${label} content: ${issue?.message ?? "JSON validation failed"}`);
  }
}

// Per-entry char cap and per-scope row cap of archive memories.
export const MAX_MEMORY_CONTENT = 2000;
export const MAX_MEMORIES_PER_SCOPE = 100;

/**
 * Per-scope cap on named pinned slots: each is a block of every run's prompt (own scope plus
 * shared, so twice this). The checkpoint slot is exempt: it is never a block.
 */
export const MAX_PINNED_PER_SCOPE = 20;

/** Reserved storage key for the carry-over slot (`pin({ key: "checkpoint" })`). */
export const CHECKPOINT_KEY = "checkpoint";

/** Pattern of a pinned slot key, enforced by the `pin` tool's argument schema. */
export const PINNED_KEY_PATTERN = /^[a-z0-9_]+$/;
export const MAX_PINNED_KEY_LENGTH = 64;

/**
 * Persistence scope. Narrower than `Actor` by one case: a storage scope may
 * be explicitly `"shared"` (space-wide), which an incoming run may or may not
 * map to — scheduled/system runs land on `shared` automatically, while a
 * dashboard-user run with `scope: "shared"` explicitly is the runtime
 * opting into space-wide behaviour.
 */
export type PersistenceScope =
  { type: "user"; id: string } | { type: "end_user"; id: string } | { type: "shared" };

type Memory = Pick<
  PackagePersistenceRow,
  "id" | "content" | "runId" | "createdAt" | "pinned" | "actorType" | "actorId"
>;

// `key` is narrowed to non-null: the pinned-slot query filters `key IS NOT NULL`
// (archive rows carry `key: null`), so the row type's nullable `key` is replaced.
type PinnedSlotRow = Pick<
  PackagePersistenceRow,
  "id" | "content" | "runId" | "actorType" | "actorId" | "createdAt" | "updatedAt"
> & { key: string };

// --- Actor ↔ storage translation --------------------------------------------

/** Produce the storage-shape `{actor_type, actor_id}` from a scope. */
function storageActor(scope: PersistenceScope): {
  actorType: "user" | "end_user" | "shared";
  actorId: string | null;
} {
  if (scope.type === "shared") return { actorType: "shared", actorId: null };
  if (scope.type === "end_user") return { actorType: "end_user", actorId: scope.id };
  return { actorType: "user", actorId: scope.id };
}

/**
 * Build the WHERE clause that narrows a query to a single persistence
 * scope. Encapsulates the `shared` ↔ `(actor_type, actor_id)` translation
 * so every read/write path uses the exact same predicate (a divergence
 * here would silently leak rows across actors).
 */
function buildScopeFilter(scope: PersistenceScope) {
  const { actorType, actorId } = storageActor(scope);
  return actorType === "shared"
    ? and(eq(packagePersistence.actorType, "shared"), isNull(packagePersistence.actorId))
    : and(eq(packagePersistence.actorType, actorType), eq(packagePersistence.actorId, actorId!));
}

/**
 * Visibility filter: shared rows always visible + actor-specific rows for
 * this exact actor. Used by every read path that must NOT leak across
 * actors. Pure scheduler/system runs (`scope.type === 'shared'`) collapse
 * to the shared bucket only.
 */
function buildVisibilityFilter(scope: PersistenceScope) {
  const { actorType, actorId } = storageActor(scope);
  if (actorType === "shared") {
    return and(eq(packagePersistence.actorType, "shared"), isNull(packagePersistence.actorId));
  }
  return or(
    and(eq(packagePersistence.actorType, "shared"), isNull(packagePersistence.actorId)),
    and(eq(packagePersistence.actorType, actorType), eq(packagePersistence.actorId, actorId!)),
  );
}

/**
 * Narrow an `Actor` (platform convention) into a `PersistenceScope`. Passing
 * `null` is the "scheduled / system run" path — maps to `shared`.
 */
export function scopeFromActor(actor: Actor | null): PersistenceScope {
  if (!actor) return { type: "shared" };
  return actor;
}

// --- Checkpoint -------------------------------------------------------------

/**
 * Read the checkpoint for a given scope, with `shared` fallback.
 *
 * The fallback chain is deliberately narrow: we look up the actor-specific
 * row first, then `shared` if missing. We do NOT cascade the other way (a
 * `shared` read never returns a specific actor's checkpoint) — that would
 * leak cross-actor state on schedule-driven runs.
 */
export async function getCheckpoint(
  packageId: string,
  spaceId: string,
  scope: PersistenceScope,
): Promise<unknown | null> {
  const { actorType, actorId } = storageActor(scope);

  if (actorType !== "shared") {
    const [row] = await db
      .select({ content: packagePersistence.content })
      .from(packagePersistence)
      .where(
        and(
          eq(packagePersistence.packageId, packageId),
          eq(packagePersistence.spaceId, spaceId),
          eq(packagePersistence.key, CHECKPOINT_KEY),
          eq(packagePersistence.actorType, actorType),
          eq(packagePersistence.actorId, actorId!),
        ),
      )
      .limit(1);
    if (row) return row.content ?? null;
  }

  const [shared] = await db
    .select({ content: packagePersistence.content })
    .from(packagePersistence)
    .where(
      and(
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        eq(packagePersistence.key, CHECKPOINT_KEY),
        eq(packagePersistence.actorType, "shared"),
        isNull(packagePersistence.actorId),
      ),
    )
    .limit(1);
  return shared?.content ?? null;
}

/**
 * Overwrite the named pinned slot for a given scope. Targets the partial
 * unique index `pkp_key_unique` (WHERE key IS NOT NULL). Hand-rolled SQL
 * because Drizzle's `onConflictDoUpdate` doesn't support specifying an
 * expression-based conflict target, and the `ON CONFLICT` columns must
 * match the index byte-for-byte.
 *
 * `key === "checkpoint"` is the carry-over slot snapshotted onto runs.checkpoint;
 * every other key is a Letta-style named pinned block, bounded at
 * {@link MAX_PINNED_PER_SCOPE} per `(package, space, scope)`.
 */
export async function upsertPinned(
  packageId: string,
  spaceId: string,
  orgId: string,
  scope: PersistenceScope,
  key: string,
  content: unknown,
  runId: string | null,
): Promise<{ id: number; created: boolean }> {
  assertValidContent(content, key === CHECKPOINT_KEY ? "checkpoint" : "pinned slot");

  const { actorType, actorId } = storageActor(scope);
  const contentJson = sql`${JSON.stringify(toPgSafe(content ?? null))}::jsonb`;

  return db.transaction(async (tx) => {
    // Only creating a key counts against the cap; rewriting one always passes.
    // The per-scope advisory lock serialises the check and the insert, so two
    // concurrent new keys cannot both take the last free slot.
    if (key !== CHECKPOINT_KEY) {
      const lockKey = `package-pinned:${packageId}:${spaceId}:${actorType}:${actorId ?? ""}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`);
      const keys = await tx
        .select({ key: packagePersistence.key })
        .from(packagePersistence)
        .where(
          and(
            eq(packagePersistence.packageId, packageId),
            eq(packagePersistence.spaceId, spaceId),
            // `<>` excludes the null-key archive rows too.
            ne(packagePersistence.key, CHECKPOINT_KEY),
            buildScopeFilter(scope),
          ),
        );
      if (keys.length >= MAX_PINNED_PER_SCOPE && !keys.some((row) => row.key === key)) {
        throw invalidRequest(
          `the limit of ${MAX_PINNED_PER_SCOPE} pinned slots for this scope is reached; ` +
            `rewrite an existing key instead of creating "${key}"`,
          "key",
        );
      }
    }

    const written = await tx.execute(sql`
      INSERT INTO ${packagePersistence}
        (package_id, space_id, org_id, key, pinned, actor_type, actor_id, content, run_id, created_at, updated_at)
      VALUES
        (${packageId}, ${spaceId}, ${orgId}, ${key}, true, ${actorType}, ${actorId}, ${contentJson}, ${runId}, NOW(), NOW())
      ON CONFLICT (package_id, space_id, actor_type, (COALESCE(actor_id, '__shared__')), key) WHERE key IS NOT NULL
      DO UPDATE SET
        content    = EXCLUDED.content,
        run_id     = EXCLUDED.run_id,
        updated_at = NOW()
      RETURNING id, (xmax = 0) AS created
    `);
    const [row] = toRows<{ id: number; created: boolean }>(written);
    return { id: Number(row!.id), created: row!.created };
  });
}

/** Delete a single pinned slot row by id, scoped to (package, space). Covers any non-null key. */
export async function deletePinnedSlotById(
  writer: AgentWriter,
  id: number,
  packageId: string,
  spaceId: string,
): Promise<boolean> {
  await assertAssistantWrite(writer, packageId);
  const deleted = await db
    .delete(packagePersistence)
    .where(
      and(
        eq(packagePersistence.id, id),
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        sql`${packagePersistence.key} IS NOT NULL`,
      ),
    )
    .returning({ id: packagePersistence.id });
  return deleted.length > 0;
}

/** Delete the checkpoint row for a specific scope. */
export async function deleteCheckpoint(
  writer: AgentWriter,
  packageId: string,
  spaceId: string,
  scope: PersistenceScope,
): Promise<boolean> {
  await assertAssistantWrite(writer, packageId);
  const deleted = await db
    .delete(packagePersistence)
    .where(
      and(
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        eq(packagePersistence.key, CHECKPOINT_KEY),
        buildScopeFilter(scope),
      ),
    )
    .returning({ id: packagePersistence.id });
  return deleted.length > 0;
}

/**
 * List every named pinned slot row for an agent (any non-null `key`).
 * Includes the `checkpoint` carry-over slot alongside Letta-style
 * named blocks (`persona`, `goals`, …). Passing `scope: undefined` skips
 * the visibility filter — admin paths use that to inspect pinned slots
 * across every actor. Optionally narrows to slots written during a
 * specific run via `runId`.
 */
export async function listPinnedSlots(
  packageId: string,
  spaceId: string,
  scope?: PersistenceScope,
  runId?: string,
): Promise<PinnedSlotRow[]> {
  const rows = await db
    .select({
      id: packagePersistence.id,
      key: packagePersistence.key,
      content: packagePersistence.content,
      runId: packagePersistence.runId,
      actorType: packagePersistence.actorType,
      actorId: packagePersistence.actorId,
      createdAt: packagePersistence.createdAt,
      updatedAt: packagePersistence.updatedAt,
    })
    .from(packagePersistence)
    .where(
      and(
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        sql`${packagePersistence.key} IS NOT NULL`,
        ...(scope ? [buildVisibilityFilter(scope)!] : []),
        ...(runId ? [eq(packagePersistence.runId, runId)] : []),
      ),
    )
    .orderBy(desc(packagePersistence.updatedAt));

  return rows as PinnedSlotRow[];
}

// --- Memories ---------------------------------------------------------------

/**
 * Read every memory visible to a scope. Includes both pinned + archive
 * rows — the UI tab uses this to show all memories regardless of
 * visibility tier. Passing `scope: undefined` skips the visibility filter,
 * exactly as in `listPinnedSlots`.
 */
export async function listMemories(
  packageId: string,
  spaceId: string,
  scope?: PersistenceScope,
  runId?: string,
): Promise<Memory[]> {
  const rows = await db
    .select({
      id: packagePersistence.id,
      content: packagePersistence.content,
      runId: packagePersistence.runId,
      createdAt: packagePersistence.createdAt,
      pinned: packagePersistence.pinned,
      actorType: packagePersistence.actorType,
      actorId: packagePersistence.actorId,
    })
    .from(packagePersistence)
    .where(
      and(
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        isNull(packagePersistence.key),
        ...(scope ? [buildVisibilityFilter(scope)!] : []),
        ...(runId ? [eq(packagePersistence.runId, runId)] : []),
      ),
    )
    .orderBy(asc(packagePersistence.createdAt));

  return rows as Memory[];
}

/**
 * Archive recall — backs the agent-facing `recall_memory` MCP tool.
 *
 * Returns archive memories (`pinned=false`) visible to the scope, optionally
 * narrowed by an ILIKE substring match on text content. This is intentionally
 * a flat substring search, not vector retrieval — by design for now,
 * we draw the line here. JSON content (non-string) is excluded from `query`
 * filtering since the index isn't text-typed; pass no query to get all
 * archive rows.
 *
 * Sorted `createdAt DESC` so the agent sees the most recent learnings
 * first. `RECALL_LIMIT_MAX` bounds the `recall_memory` tool's `limit`: a scope read whole, as
 * making room in a full one asks.
 */
export const RECALL_LIMIT_DEFAULT = 10;
export const RECALL_LIMIT_MAX = MAX_MEMORIES_PER_SCOPE;

export async function recallMemories(
  packageId: string,
  spaceId: string,
  scope: PersistenceScope,
  opts: { query?: string; limit?: number } = {},
): Promise<Memory[]> {
  const conditions = [
    eq(packagePersistence.packageId, packageId),
    eq(packagePersistence.spaceId, spaceId),
    isNull(packagePersistence.key),
    eq(packagePersistence.pinned, false),
    buildVisibilityFilter(scope)!,
  ];
  const query = opts.query?.trim();
  if (query) {
    // jsonb stringified for ILIKE: matches both string and structured
    // content without a separate index. Cheap on the modest row counts
    // we cap memories at; replace with FTS / pgvector if cardinality grows.
    conditions.push(ilike(sql`${packagePersistence.content}::text`, likeContains(query)));
  }

  const rows = await db
    .select({
      id: packagePersistence.id,
      content: packagePersistence.content,
      runId: packagePersistence.runId,
      createdAt: packagePersistence.createdAt,
      pinned: packagePersistence.pinned,
      actorType: packagePersistence.actorType,
      actorId: packagePersistence.actorId,
    })
    .from(packagePersistence)
    .where(and(...conditions))
    .orderBy(desc(packagePersistence.createdAt), desc(packagePersistence.id))
    .limit(opts.limit ?? RECALL_LIMIT_DEFAULT);

  return rows as Memory[];
}

/**
 * Append one archive memory (`pinned=false`) for a scope — the `note` tool's
 * write. Bounded at {@link MAX_MEMORIES_PER_SCOPE} per `(package, space,
 * scope)`. Returns `false`, writing nothing, when the scope is full. A
 * per-scope advisory lock serialises the count and the insert, so parallel
 * calls cannot pass the cap.
 */
export async function addMemory(
  packageId: string,
  spaceId: string,
  orgId: string,
  scope: PersistenceScope,
  content: string,
  runId: string,
): Promise<number | null> {
  const { actorType, actorId } = storageActor(scope);
  return db.transaction(async (tx) => {
    const lockKey = `package-memories:${packageId}:${spaceId}:${actorType}:${actorId ?? ""}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`);
    const [row] = await tx
      .select({ count: count() })
      .from(packagePersistence)
      .where(
        and(
          eq(packagePersistence.packageId, packageId),
          eq(packagePersistence.spaceId, spaceId),
          isNull(packagePersistence.key),
          buildScopeFilter(scope),
        ),
      );
    if ((row?.count ?? 0) >= MAX_MEMORIES_PER_SCOPE) return null;
    const [saved] = await tx
      .insert(packagePersistence)
      .values({
        packageId,
        spaceId,
        orgId,
        key: null,
        pinned: false,
        actorType,
        actorId,
        content: toPgSafe(content),
        runId,
      })
      .returning({ id: packagePersistence.id });
    return saved!.id;
  });
}

/** The memory one actor keeps with an agent in a space: what a run writes, and its person corrects. */
export interface MemoryOf {
  packageId: string;
  spaceId: string;
  scope: PersistenceScope;
}

/** A note of `of`: an archive memory or a pinned slot, never the checkpoint of its runs. */
const ownNote = ({ packageId, spaceId, scope }: MemoryOf) =>
  and(
    eq(packagePersistence.packageId, packageId),
    eq(packagePersistence.spaceId, spaceId),
    buildScopeFilter(scope),
    or(isNull(packagePersistence.key), ne(packagePersistence.key, CHECKPOINT_KEY)),
  );

/**
 * Replace the text of a note of `of`, written by `runId`, or by the person for `null`. `false`: it
 * has no such note.
 */
export async function replaceNote(
  of: MemoryOf,
  id: number,
  content: string,
  runId: string | null,
): Promise<boolean> {
  const replaced = await db
    .update(packagePersistence)
    .set({ content: toPgSafe(content), runId, updatedAt: new Date() })
    .where(and(ownNote(of), eq(packagePersistence.id, id)))
    .returning({ id: packagePersistence.id });
  return replaced.length > 0;
}

/** Delete a note of `of`, a pinned slot by its key; which one it was. `null`: it has no such note. */
export async function deleteNote(
  of: MemoryOf,
  note: { id: number } | { key: string },
): Promise<{ id: number; key: string | null } | null> {
  const named =
    "id" in note ? eq(packagePersistence.id, note.id) : eq(packagePersistence.key, note.key);
  const deleted = await db
    .delete(packagePersistence)
    .where(and(ownNote(of), named))
    .returning({ id: packagePersistence.id, key: packagePersistence.key });
  return deleted[0] ?? null;
}

/** Every note of `of`, oldest first, and what wrote each one last: `null` for the person. */
export async function listNotes(of: MemoryOf) {
  return db
    .select({
      id: packagePersistence.id,
      key: packagePersistence.key,
      content: packagePersistence.content,
      createdAt: packagePersistence.createdAt,
      updatedAt: packagePersistence.updatedAt,
      runId: packagePersistence.runId,
      scheduleId: runs.scheduleId,
      chatSessionId: sql<
        string | null
      >`COALESCE(${runs.messageSessionId}, ${runs.originChatSessionId})`,
    })
    .from(packagePersistence)
    .leftJoin(runs, eq(runs.id, packagePersistence.runId))
    .where(ownNote(of))
    .orderBy(asc(packagePersistence.createdAt), asc(packagePersistence.id));
}

/** Delete every note of `of`; how many there were. */
export async function clearNotes(of: MemoryOf): Promise<number> {
  const deleted = await db
    .delete(packagePersistence)
    .where(ownNote(of))
    .returning({ id: packagePersistence.id });
  return deleted.length;
}

/** Delete a single memory by id, scoped to (package, space). */
export async function deleteMemory(
  writer: AgentWriter,
  id: number,
  packageId: string,
  spaceId: string,
): Promise<boolean> {
  await assertAssistantWrite(writer, packageId);
  const deleted = await db
    .delete(packagePersistence)
    .where(
      and(
        eq(packagePersistence.id, id),
        eq(packagePersistence.packageId, packageId),
        eq(packagePersistence.spaceId, spaceId),
        isNull(packagePersistence.key),
      ),
    )
    .returning({ id: packagePersistence.id });
  return deleted.length > 0;
}

/**
 * Delete every memory row for (package, space), optionally narrowed to a
 * specific scope. Passing `undefined` for `scope` wipes memories across
 * every actor — used by the admin "clear all memories" route.
 */
export async function deleteAllMemories(
  writer: AgentWriter,
  packageId: string,
  spaceId: string,
  scope?: PersistenceScope,
): Promise<number> {
  await assertAssistantWrite(writer, packageId);
  const baseWhere = and(
    eq(packagePersistence.packageId, packageId),
    eq(packagePersistence.spaceId, spaceId),
    isNull(packagePersistence.key),
    ...(scope ? [buildScopeFilter(scope)] : []),
  );

  const deleted = await db
    .delete(packagePersistence)
    .where(baseWhere)
    .returning({ id: packagePersistence.id });
  return deleted.length;
}
