// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`transcript_entries`): one row per settled entry, appended, owned by a
 * run or a conversation. A run is one turn, whose id is the run id.
 */

import { and, desc, eq, gt, inArray, not, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, packages, runs, transcriptEntries } from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { isTruncationMarker } from "@appstrate/core/bounded-content";
import {
  boundTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  TRANSCRIPT_PART_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { type DbOrTx } from "../../lib/db-helpers.ts";
import { readsAgentContent } from "../../lib/permissions.ts";
import type { OrgScope, SpaceScope } from "../../lib/scope.ts";
import { logger } from "../../lib/logger.ts";

export type TranscriptStep = Extract<TranscriptEntryBody, { kind: "step" }>;

/** Who an entry belongs to: a run (its one turn), or a conversation's turn. */
export type TranscriptOwner = { runId: string } | { chatSessionId: string; turnId: string };

/** Whose entries a read lists: a run's, or every turn of a conversation. */
export type TranscriptReadOwner = { runId: string } | { chatSessionId: string };

/** A `warning` step: `{ message, code, ...details }`. */
export function warningStep(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  level: "info" | "warn" = "warn",
): TranscriptStep {
  return transcriptStep("warning", level, { message, code, ...details });
}

/** The step that takes the place of a run event the platform could not store. */
export function eventRejectedStep(eventType: string, message: string): TranscriptStep {
  return warningStep("event_rejected", message, { event_type: eventType });
}

/** Smallest part budget the store backstop bounds an entry to. */
const MIN_PART_BYTES = 256;

function entryBytes(entry: TranscriptEntryBody): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/**
 * `entry` with every part within {@link TRANSCRIPT_PART_BYTE_LIMIT} (an entry ingested over HTTP
 * from a remote runner arrives unbounded), then within {@link TRANSCRIPT_ENTRY_BYTE_LIMIT}: bounded
 * again, at halving part budgets, until it fits. Never dropped: an entry no budget fits (thousands
 * of parts) is stored at the smallest.
 */
function fitEntry(entry: TranscriptEntryBody, owner: TranscriptOwner): TranscriptEntryBody {
  const bytes = entryBytes(entry);
  let budget = TRANSCRIPT_PART_BYTE_LIMIT;
  let bounded = boundTranscriptEntry(entry, budget);
  for (; entryBytes(bounded) > TRANSCRIPT_ENTRY_BYTE_LIMIT && budget > MIN_PART_BYTES;) {
    budget /= 2;
    bounded = boundTranscriptEntry(entry, budget);
  }
  const storedBytes = entryBytes(bounded);
  if (bytes > TRANSCRIPT_ENTRY_BYTE_LIMIT) {
    logger.warn("transcript entry over the store's budget: bounded", {
      ...owner,
      kind: entry.kind,
      bytes,
      storedBytes,
      partBudgetBytes: budget,
    });
  }
  return bounded;
}

function ownerColumns(owner: TranscriptOwner) {
  return "runId" in owner
    ? { runId: owner.runId, chatSessionId: null, turnId: owner.runId }
    : { runId: null, chatSessionId: owner.chatSessionId, turnId: owner.turnId };
}

/**
 * Order the commits of `owner`'s appends: `transcript_entries.id` is allocated at INSERT, so two
 * writers on one owner could otherwise commit out of id order, and a reader resuming `after` the
 * higher id would skip the lower one for good. The lock is held to the end of the transaction.
 *
 * The owner's row is locked FOR KEY SHARE first (what the INSERT's foreign key takes anyway): a
 * transaction holding that row FOR UPDATE (the run finalize) appends under its own lock, so
 * taking the advisory lock before waiting on the row would close a cycle with it. Row, then
 * advisory lock, and nothing else is taken while this one is held.
 */
async function lockOwnerAppends(
  tx: DbOrTx,
  scope: OrgScope,
  owner: TranscriptOwner,
): Promise<void> {
  if ("runId" in owner) {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, owner.runId), eq(runs.orgId, scope.orgId)))
      .for("key share");
  } else {
    await tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.id, owner.chatSessionId), eq(chatSessions.orgId, scope.orgId)))
      .for("key share");
  }
  const key = "runId" in owner ? owner.runId : owner.chatSessionId;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`transcript:${key}`})::bigint)`);
}

/**
 * Append `entries` in order; returns their positions, which are committed in order per owner
 * ({@link lockOwnerAppends}). A conversation records no system instructions
 * (`@appstrate/core/transcript`): a `system` message there is refused, whole batch.
 */
export async function appendTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptOwner,
  entries: readonly TranscriptEntryBody[],
  executor: DbOrTx = db,
): Promise<number[]> {
  if (entries.length === 0) return [];
  if (
    "chatSessionId" in owner &&
    entries.some((entry) => entry.kind === "message" && entry.role === "system")
  ) {
    throw new Error("A conversation's transcript records no system message");
  }
  const columns = ownerColumns(owner);
  const values = entries.map((entry) => {
    const stored = fitEntry(toPgSafe(entry), owner);
    return { orgId: scope.orgId, ...columns, kind: stored.kind, entry: stored };
  });
  const write = async (tx: DbOrTx): Promise<number[]> => {
    await lockOwnerAppends(tx, scope, owner);
    const rows = await tx.insert(transcriptEntries).values(values).returning({
      id: transcriptEntries.id,
    });
    return rows.map((row) => row.id);
  };
  // A caller's transaction keeps the lock to its own end; alone, the append is its own.
  return executor === db ? db.transaction(write) : write(executor);
}

/** Append one entry; returns its position. */
export async function appendTranscriptEntry(
  scope: OrgScope,
  owner: TranscriptOwner,
  entry: TranscriptEntryBody,
  executor: DbOrTx = db,
): Promise<number> {
  const [id] = await appendTranscriptEntries(scope, owner, [entry], executor);
  return id!;
}

/**
 * Best-effort form of {@link appendTranscriptEntry} for a platform step beside the run's work: a
 * failed write is logged, never thrown.
 */
export async function recordRunStep(
  scope: OrgScope,
  runId: string,
  step: TranscriptStep,
): Promise<void> {
  try {
    await appendTranscriptEntry(scope, { runId }, step);
  } catch (err) {
    logger.warn("failed to record a run's transcript step", {
      runId,
      type: step.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The message roles of a run's transcript a reader is not given. */
export type TranscriptWithheld = ReadonlySet<"system" | "user">;

/** What a reader of a conversation's transcript is given: all of it. */
export const NOTHING_WITHHELD: TranscriptWithheld = new Set();

/**
 * What a reader of `runId`'s transcript is not given, by the rule that guards `runs.input` and an
 * agent's prompt: the run's `system` message is the agent's prompt, and its `user` messages carry
 * the task with the input's editor-imposed values, so a reader without `agents:read` in the run's
 * space gets neither, and a `system` agent's prompt is nobody's. An inline run's packages are
 * caller-provided and stay visible, as `runs.input` does. A run with no row withholds both.
 */
export async function runTranscriptWithheld(
  scope: SpaceScope,
  runId: string,
  permissions: ReadonlySet<string>,
): Promise<TranscriptWithheld> {
  const [row] = await db
    .select({ source: packages.source, ephemeral: packages.ephemeral })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(and(eq(runs.id, runId), eq(runs.orgId, scope.orgId), eq(runs.spaceId, scope.spaceId)))
    .limit(1);
  if (!row) return new Set(["system", "user"]);
  const caller = row.ephemeral === true || readsAgentContent(permissions);
  const withheld = new Set<"system" | "user">();
  if (!caller) withheld.add("user");
  if (!caller || row.source === "system") withheld.add("system");
  return withheld;
}

/** The SQL filter dropping the withheld roles' messages; `undefined` when none is. */
function withheldFilter(withheld: TranscriptWithheld): SQL | undefined {
  if (withheld.size === 0) return undefined;
  return not(
    and(
      eq(transcriptEntries.kind, "message"),
      inArray(sql`(${transcriptEntries.entry} ->> 'role')`, [...withheld]),
    )!,
  );
}

function ownedBy(scope: OrgScope, owner: TranscriptReadOwner) {
  return [
    eq(transcriptEntries.orgId, scope.orgId),
    "runId" in owner
      ? eq(transcriptEntries.runId, owner.runId)
      : eq(transcriptEntries.chatSessionId, owner.chatSessionId),
  ];
}

/** The entry of `owner` at position `id`; `null` when `owner` holds none there, or it is withheld. */
export async function readTranscriptEntry(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  id: number,
  withheld: TranscriptWithheld = NOTHING_WITHHELD,
): Promise<TranscriptEntry | null> {
  const [row] = await db
    .select({ id: transcriptEntries.id, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(eq(transcriptEntries.id, id), ...ownedBy(scope, owner), withheldFilter(withheld)))
    .limit(1);
  return row ? { ...row.entry, id: String(row.id) } : null;
}

/** The entries of `owner` after position `afterId`, in order, at most `limit`. */
export async function listTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  page: { afterId?: number | undefined; limit: number },
  withheld: TranscriptWithheld = NOTHING_WITHHELD,
): Promise<TranscriptEntry[]> {
  const filters: (SQL | undefined)[] = [...ownedBy(scope, owner), withheldFilter(withheld)];
  if (page.afterId !== undefined) filters.push(gt(transcriptEntries.id, page.afterId));
  const rows = await db
    .select({ id: transcriptEntries.id, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(...filters))
    .orderBy(transcriptEntries.id)
    .limit(page.limit);
  return rows.map((row) => ({ ...row.entry, id: String(row.id) }));
}

/**
 * The `output` the run's last `output` step carries: the payload the agent last meant to deliver
 * (`output` replaces on each call). `null` with no such step, or when the stored value is a
 * truncation marker: a cut payload is not the deliverable.
 */
export async function readLastOutputStep(scope: OrgScope, runId: string): Promise<unknown> {
  const [row] = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runId),
        eq(transcriptEntries.orgId, scope.orgId),
        eq(transcriptEntries.kind, "step"),
        sql`(${transcriptEntries.entry} ->> 'type') = 'output'`,
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(1);
  if (!row || row.entry.kind !== "step") return null;
  const output = row.entry.data.output;
  return output === undefined || isTruncationMarker(output) ? null : output;
}
