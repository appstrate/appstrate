// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`transcript_entries`): one row per settled entry, appended, owned by a
 * run or a conversation. A run is one turn, whose id is the run id.
 */

import { and, desc, eq, gt, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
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
import type { DbOrTx } from "../../lib/db-helpers.ts";
import type { OrgScope } from "../../lib/scope.ts";
import { logger } from "../../lib/logger.ts";
import { invalidRequest } from "../../lib/errors.ts";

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
 * `entry` within {@link TRANSCRIPT_ENTRY_BYTE_LIMIT}: bounded again, at halving part budgets, until
 * it fits. Never dropped: an entry no budget fits (thousands of parts) is stored at the smallest.
 */
function fitEntry(entry: TranscriptEntryBody, owner: TranscriptOwner): TranscriptEntryBody {
  const bytes = entryBytes(entry);
  if (bytes <= TRANSCRIPT_ENTRY_BYTE_LIMIT) return entry;
  let bounded = entry;
  let budget = TRANSCRIPT_PART_BYTE_LIMIT;
  for (; budget >= MIN_PART_BYTES; budget /= 2) {
    bounded = boundTranscriptEntry(entry, budget);
    if (entryBytes(bounded) <= TRANSCRIPT_ENTRY_BYTE_LIMIT) break;
  }
  logger.warn("transcript entry over the store's budget: bounded", {
    ...owner,
    kind: entry.kind,
    bytes,
    storedBytes: entryBytes(bounded),
    partBudgetBytes: Math.max(budget, MIN_PART_BYTES),
  });
  return bounded;
}

function ownerColumns(owner: TranscriptOwner) {
  return "runId" in owner
    ? { runId: owner.runId, chatSessionId: null, turnId: owner.runId }
    : { runId: null, chatSessionId: owner.chatSessionId, turnId: owner.turnId };
}

/** Append `entries` in order; returns their positions. */
export async function appendTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptOwner,
  entries: readonly TranscriptEntryBody[],
  executor: DbOrTx = db,
): Promise<number[]> {
  if (entries.length === 0) return [];
  const columns = ownerColumns(owner);
  const rows = await executor
    .insert(transcriptEntries)
    .values(
      entries.map((entry) => {
        const stored = fitEntry(toPgSafe(entry), owner);
        return { orgId: scope.orgId, ...columns, kind: stored.kind, entry: stored };
      }),
    )
    .returning({ id: transcriptEntries.id });
  return rows.map((row) => row.id);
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

function ownedBy(scope: OrgScope, owner: TranscriptReadOwner) {
  return [
    eq(transcriptEntries.orgId, scope.orgId),
    "runId" in owner
      ? eq(transcriptEntries.runId, owner.runId)
      : eq(transcriptEntries.chatSessionId, owner.chatSessionId),
  ];
}

/** An entry position as a client sends it (`?after=`, `Last-Event-ID`): int8-safe digits. */
const POSITION = /^(0|[1-9][0-9]{0,15})$/;

/**
 * The position `raw` names; `undefined` when absent or empty. Anything else is a 400 naming
 * `param`: a position comes from this API, never from a stale bookmark.
 */
export function parseTranscriptPosition(
  raw: string | undefined,
  param: string,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const position = POSITION.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(position)) {
    throw invalidRequest(`${param} must be an entry id (a non-negative integer)`, param);
  }
  return position;
}

/** The entry of `owner` at position `id`; `null` when `owner` holds none there. */
export async function readTranscriptEntry(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  id: number,
): Promise<TranscriptEntry | null> {
  const [row] = await db
    .select({ id: transcriptEntries.id, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(eq(transcriptEntries.id, id), ...ownedBy(scope, owner)))
    .limit(1);
  return row ? { ...row.entry, id: String(row.id) } : null;
}

/** The entries of `owner` after position `afterId`, in order, at most `limit`. */
export async function listTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  page: { afterId?: number | undefined; limit: number },
): Promise<TranscriptEntry[]> {
  const filters = ownedBy(scope, owner);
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
