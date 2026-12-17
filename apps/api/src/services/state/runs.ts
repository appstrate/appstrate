// SPDX-License-Identifier: Apache-2.0

import {
  eq,
  and,
  ne,
  gt,
  lt,
  or,
  asc,
  desc,
  isNotNull,
  isNull,
  inArray,
  count,
  gte,
  lte,
  max,
  exists,
  type SQL,
  sql,
} from "drizzle-orm";
import { runListConditions, type GlobalRunListFilters } from "../../lib/run-list-filters.ts";
import { projectFields } from "../../lib/list-query.ts";
import { db, type Db } from "@appstrate/db/client";
import type { UnavailableToolReason } from "@appstrate/core/sidecar-types";
import { toPgSafe } from "@appstrate/db/pg-safe";
import {
  runs,
  runLogs,
  packages,
  packageVersions,
  profiles,
  endUsers,
  apiKeys,
  schedules,
  spaces,
  llmUsage,
  organizations,
  files,
  fileLinks,
  chatSessions,
  type PricingStatus,
  type InferenceRoute,
  type RunSize,
} from "@appstrate/db/schema";
import {
  activeRunStatusValues,
  terminalRunStatusValues,
  type RunStatus,
} from "@appstrate/core/run-status";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { getErrorMessage } from "@appstrate/core/errors";
import { extractFileIds } from "@appstrate/core/file-uri";
import { getEnv } from "@appstrate/env";
import { logger } from "../../lib/logger.ts";
import { listResponse } from "@appstrate/core/list-query";
import { olderThanTimestampCursor, scopedWhere } from "../../lib/db-helpers.ts";
import { orgOrSystemFilter } from "../../lib/package-helpers.ts";
import { type Actor, actorFilter } from "../../lib/actor.ts";
import { runReadCondition } from "../../lib/run-visibility.ts";
import { readsAgentContent, type SpaceGrant } from "../../lib/permissions.ts";
import { countsByPackage, recordRunFinished, unreadRunCondition } from "./run-reads.ts";
import { boundRunLogData, runLogDataSchema } from "../../lib/jsonb-schemas.ts";
import { ApiError, conflict, forbidden, invalidRequest, notFound } from "../../lib/errors.ts";
import { getPlatformRunLimits } from "../run-limits.ts";
import { detachOrDeleteContainedFiles } from "../files.ts";
import { enqueueStorageDeletion } from "../storage-deletion.ts";
import { runWorkspaceDeletionJobs } from "../run-workspace-storage.ts";
import { normalizeScope } from "@appstrate/core/naming";
import { VERSION_SELECTOR_DRAFT } from "../agent-version-resolver.ts";
import type { LlmUsageLedgerRow, ModelCost } from "@appstrate/core/module";
import type { ModelPayer } from "@appstrate/core/model-payer";
import {
  resolvedConnectionMapSchema,
  runIntegrationsUnboundSchema,
  type ConnectionOverrides,
  type ResolvedConnectionMap,
  type RunIntegrationUnbound,
} from "@appstrate/core/integration";
import type { z } from "zod";
import { tokenUsageSchema, type TokenUsage } from "@appstrate/core/token-usage";
import { runModelErrorWire } from "@appstrate/shared-types";
import type { SpaceScope, OrgScope } from "../../lib/scope.ts";
import {
  modelGenerationSettingsSchema,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import type {
  RunWireDto,
  EnrichedRun,
  RunConnectionUsed,
  RunIntegrationUnboundWire,
  ListEnvelope,
} from "@appstrate/shared-types";

export const RUN_HISTORY_FIELDS = ["checkpoint", "result"] as const;
export type RunHistoryField = (typeof RUN_HISTORY_FIELDS)[number];
export const RUN_HISTORY_LIMIT_DEFAULT = 10;
/** Most past runs one `run_history` call returns. */
export const RUN_HISTORY_LIMIT_MAX = 50;

/**
 * The `@scope/name` a run's agent is known by, recovered for the case where the
 * agent no longer exists.
 *
 * `runs.package_id` is `ON DELETE SET NULL` (schema/runs.ts): deleting the
 * source agent mid-run nulls the column while the run survives for
 * observability/billing. Every consumer downstream (finalize, the internal
 * run-context endpoint, `getRunEffectiveAgent`'s `agent_deleted` report) needs a
 * printable, stable id — so fall back to the INSERT-time snapshot, stamped on
 * the row precisely for this case, and only then to a neutral sentinel.
 *
 * The sentinel is LIVE, not a legacy path: `agent_scope`/`agent_name` are
 * nullable and both writers still persist NULL when they have nothing to
 * snapshot (`params.agentScope ?? null`, `agentDenorm?.scope ?? null` below).
 * A run launched with no resolvable agent identity reaches it today.
 */
export function runAgentIdentity(row: {
  packageId: string | null;
  agentScope: string | null;
  agentName: string | null;
}): string {
  return (
    row.packageId ??
    (row.agentScope && row.agentName ? `@${row.agentScope}/${row.agentName}` : "@deleted/unknown")
  );
}

/**
 * Run-log writes are high-volume and best-effort — a `data` payload should not
 * fail the surrounding event ingestion. An oversized one is cut to fit with a
 * visible marker ({@link boundRunLogData}), never dropped for its size; only a
 * payload that is not JSON at all is dropped, with the reason logged.
 */
function safeRunLogData(value: Record<string, unknown> | null) {
  if (value == null) return null;
  let bounded = value;
  try {
    const bytes = Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
    bounded = boundRunLogData(value, bytes);
    if (bounded !== value) logger.warn("Truncated oversized run_logs.data payload", { bytes });
  } catch {
    // Not serialisable (a cycle, a bigint): the schema below refuses it.
  }
  const result = runLogDataSchema.safeParse(bounded);
  if (!result.success) {
    logger.warn("Dropped invalid run_logs.data payload", {
      reason: result.error.issues[0]?.message,
    });
    return null;
  }
  return result.data;
}

import { toISO } from "../../lib/date-helpers.ts";

/**
 * Shared SELECT shape for enriched-run reads. The three callers
 * (`listRunsWithFilter`, `listGlobalRuns`, `getRunFull`) each pair this
 * with the same five LEFT JOINs on `profiles`/`endUsers`/`apiKeys`/
 * `schedules`/`packages` — extracted here to keep the JOIN list inline
 * (Drizzle's query-builder types don't compose well through a helper).
 */
/**
 * The `runs` columns an enriched read actually needs — every column the wire
 * DTO projects, plus `resolvedConnections` (projected into `connections_used`)
 * and `input` (scanned for `appfile://` ids).
 *
 * Named explicitly rather than passing the whole `runs` table because the row
 * is WIDER than the DTO: `modelCost`, `resolvedIntegrationVersions`,
 * `chatSessionId`, `sinkSecretEncrypted`, `sinkExpiresAt`, `sinkClosedAt`,
 * `lastEventSequence`, `lastHeartbeatAt` and `bootDeadlineAt` are never read by `mapEnrichedRun`,
 * so selecting them made every list read carry (and every list page transfer
 * from Postgres) bytes nobody looks at — `sinkSecretEncrypted` being an
 * AES-256-GCM credential ciphertext, which is now not even loaded into the API
 * process on a list read.
 *
 * The DTO mapper derives its parameter type from THIS object (`RunProjection`),
 * so a column dropped here without dropping it from the DTO fails typecheck
 * rather than turning into `undefined` on the wire.
 */
const enrichedRunColumns = {
  id: runs.id,
  packageId: runs.packageId,
  userId: runs.userId,
  endUserId: runs.endUserId,
  apiKeyId: runs.apiKeyId,
  orgId: runs.orgId,
  spaceId: runs.spaceId,
  scheduleId: runs.scheduleId,
  status: runs.status,
  input: runs.input,
  result: runs.result,
  artifacts: runs.artifacts,
  checkpoint: runs.checkpoint,
  error: runs.error,
  modelErrorCategory: runs.modelErrorCategory,
  modelErrorStatus: runs.modelErrorStatus,
  modelErrorMessage: runs.modelErrorMessage,
  metadata: runs.metadata,
  startedAt: runs.startedAt,
  completedAt: runs.completedAt,
  duration: runs.duration,
  cost: runs.cost,
  costPricingStatus: runs.costPricingStatus,
  runNumber: runs.runNumber,
  tokenUsage: runs.tokenUsage,
  versionLabel: runs.versionLabel,
  versionRef: runs.versionRef,
  proxyLabel: runs.proxyLabel,
  modelLabel: runs.modelLabel,
  modelSource: runs.modelSource,
  generationConfig: runs.generationConfig,
  generationConfigOverride: runs.generationConfigOverride,
  runnerName: runs.runnerName,
  runnerKind: runs.runnerKind,
  agentScope: runs.agentScope,
  agentName: runs.agentName,
  runOrigin: runs.runOrigin,
  contextSnapshot: runs.contextSnapshot,
  modelCredentialId: runs.modelCredentialId,
  modelConnectionLabel: runs.modelConnectionLabel,
  runSize: runs.runSize,
  connectionOverrides: runs.connectionOverrides,
  dependencyOverrides: runs.dependencyOverrides,
  resolvedConnections: runs.resolvedConnections,
  integrationsUnbound: runs.integrationsUnbound,
} as const;

/** Row shape produced by `enrichedRunColumns` — a strict subset of a `runs` row. */
type RunProjection = Pick<typeof runs.$inferSelect, keyof typeof enrichedRunColumns>;

/**
 * `result` and `input` are the unbounded jsonb columns of a row. A `?fields=`
 * list that does not select them reads `null` in their place, so Postgres never
 * ships them; `input` stays when `file_counts` is asked, which counts the
 * `appfile://` ids inside it.
 */
export function runColumnsFor(fields: ReadonlySet<string> | null): typeof enrichedRunColumns {
  if (!fields) return enrichedRunColumns;
  const keepInput = fields.has("input") || fields.has("file_counts");
  return {
    ...enrichedRunColumns,
    ...(fields.has("result") ? {} : { result: sql<RunProjection["result"]>`null` }),
    ...(keepInput ? {} : { input: sql<RunProjection["input"]>`null` }),
  } as typeof enrichedRunColumns;
}

function enrichedRunSelect(actor: Actor | null, fields: ReadonlySet<string> | null = null) {
  return {
    run: runColumnsFor(fields),
    userName: profiles.displayName,
    endUserName: sql<string | null>`coalesce(${endUsers.name}, ${endUsers.externalId})`,
    apiKeyName: apiKeys.name,
    scheduleName: schedules.name,
    packageEphemeral: packages.ephemeral,
    unread: unreadRunCondition(actor),
    // OUTPUT file count — correlated scalar subquery over `files`,
    // served by the `idx_files_run` (run_id-leading) index so the list
    // read stays a single query with no N+1. Coerced to Number in the mapper
    // (postgres.js returns count() as a numeric string).
    //
    // MUST filter on `purpose`: a run's materialized INPUT uploads carry the
    // same `run_id`, so an unfiltered count reported a file-input run that
    // published nothing as `input: 1, output: 1` — the very same file,
    // counted twice, straight to the user. Every other count site filters the
    // same way.
    outputFileCount: sql<number>`(
      select count(*) from ${files}
      where ${files.runId} = ${runs.id} and ${files.purpose} = 'agent_output'
    )`,
  };
}

/**
 * Null-coalescing mapper paired with `enrichedRunSelect()`. Single source
 * of truth for the "enriched run" wire shape — the three read helpers
 * call this instead of inlining the same mapping six lines six times.
 */
type EnrichedRunRow = {
  run: RunProjection;
  userName: string | null;
  endUserName: string | null;
  apiKeyName: string | null;
  scheduleName: string | null;
  packageEphemeral: boolean | null;
  unread: boolean;
  outputFileCount: number;
};

/**
 * Translate a raw Drizzle `runs` row into its public snake_case wire DTO
 * (`@appstrate/shared-types` `RunWireDto`). This is the single bridge
 * between internal storage and external JSON, and it is responsible for
 * two things `c.json()` used to do implicitly/incorrectly:
 *
 *  1. Date → ISO string conversion happens HERE (`d?.toISOString() ?? null`)
 *     so the returned value's TS type matches the wire shape end-to-end
 *     instead of being erased at Hono's untyped `c.json()` boundary.
 *  2. DB-only columns are intentionally NOT projected — and, since the read
 *     itself selects `enrichedRunColumns` rather than the whole table, are no
 *     longer even fetched from Postgres. In particular
 *     `sinkSecretEncrypted` (an AES-256-GCM credential ciphertext),
 *     `sinkExpiresAt`, `sinkClosedAt`, `lastHeartbeatAt`, `lastEventSequence`
 *     (an internal ordering counter for the signed-event ingestion path —
 *     never part of the public run shape), and `resolvedConnections` are
 *     internal server state that must never reach a client. The previous
 *     spread-the-whole-row mapper leaked the credential ciphertext.
 *
 * The DB TS field names stay camelCase (Better Auth blocker); universal
 * DB-convention fields (id, *Id, *At) stay camelCase on the wire (`docs/CASING_CONVENTIONS.md`).
 */
// The explicit `: RunWireDto` return annotation is the drift guard: tsc fails
// if the mapper produces a field not on the wire DTO (the original bug leaked
// `sinkSecretEncrypted` via a spread) or the wrong type for one. A new runs
// column is only exposed if it is added here AND to `RunWireDto` deliberately.
function runRowToWireDto(row: RunProjection): RunWireDto {
  return {
    id: row.id,
    packageId: row.packageId,
    userId: row.userId,
    endUserId: row.endUserId,
    apiKeyId: row.apiKeyId,
    orgId: row.orgId,
    spaceId: row.spaceId,
    scheduleId: row.scheduleId,
    status: row.status,
    input: row.input,
    result: row.result,
    artifacts: row.artifacts ?? null,
    checkpoint: row.checkpoint,
    error: row.error,
    model_error: runModelErrorWire({
      terminalError: row.error,
      category: row.modelErrorCategory,
      status: row.modelErrorStatus,
      message: row.modelErrorMessage,
    }),
    metadata: row.metadata,
    started_at: row.startedAt?.toISOString() ?? null,
    completed_at: row.completedAt?.toISOString() ?? null,
    duration: row.duration,
    cost: row.cost,
    cost_pricing_status: row.costPricingStatus,
    runNumber: row.runNumber,
    token_usage: readTokenUsage(row.tokenUsage, row.id),
    version_label: row.versionLabel,
    version_ref: row.versionRef,
    proxy_label: row.proxyLabel,
    model_label: row.modelLabel,
    model_source: row.modelSource,
    generation: row.generationConfig,
    generation_override: row.generationConfigOverride,
    runner_name: row.runnerName,
    runner_kind: row.runnerKind,
    // Stored bare on historical rows; emitted with the `@` sigil so every
    // API surface uses the one canonical scope format.
    agent_scope: row.agentScope ? normalizeScope(row.agentScope) : null,
    agent_name: row.agentName,
    runOrigin: row.runOrigin,
    contextSnapshot: row.contextSnapshot,
    modelCredentialId: row.modelCredentialId,
    connection_overrides: row.connectionOverrides,
    dependency_overrides: row.dependencyOverrides,
  };
}

/**
 * Project the internal `runs.resolved_connections` snapshot into the
 * display-safe `connections_used` wire shape. Drops the raw `connectionId`
 * (internal state) and keeps the denormalized label/account so the panel
 * renders even after the connection is renamed or deleted. Empty/absent → null.
 */
function projectConnectionsUsed(
  snapshot: ResolvedConnectionMap | null,
): RunConnectionUsed[] | null {
  const used = Object.entries(snapshot ?? {}).flatMap(([integrationId, bound]) =>
    bound.map((v) => ({
      integration_package_id: integrationId,
      label: v.label,
      account_id: v.accountId,
      source: v.source,
      level: v.level ?? null,
    })),
  );
  return used.length > 0 ? used : null;
}

/** `runs.resolved_connections` as read back from jsonb — parsed, never trusted as typed. */
export function readResolvedConnections(raw: unknown): ResolvedConnectionMap | null {
  return raw === null || raw === undefined ? null : resolvedConnectionMapSchema.parse(raw);
}

/**
 * The read policy of the `runs` jsonb columns a run only reports (`integrations_unbound`,
 * `token_usage`), shared by REST, realtime and ingestion: a stored value that fails its
 * schema reads as not recorded (`null`) and is logged, never thrown.
 */
function readReportedColumn<T>(
  column: string,
  schema: z.ZodType<T>,
  raw: unknown,
  runId: string,
): T | null {
  if (raw === null || raw === undefined) return null;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  logger.warn("runs jsonb column does not parse; read as not recorded", { runId, column });
  return null;
}

/** `runs.integrations_unbound`; null = not recorded. */
export function readIntegrationsUnbound(
  raw: unknown,
  runId: string,
): RunIntegrationUnbound[] | null {
  return readReportedColumn("integrations_unbound", runIntegrationsUnboundSchema, raw, runId);
}

/** `runs.token_usage`; null = not recorded. */
export function readTokenUsage(raw: unknown, runId: string): TokenUsage | null {
  return readReportedColumn("token_usage", tokenUsageSchema, raw, runId);
}

function projectIntegrationsUnbound(
  raw: unknown,
  runId: string,
): RunIntegrationUnboundWire[] | null {
  return (
    readIntegrationsUnbound(raw, runId)?.map((u) => ({
      integration_package_id: u.integrationId,
      code: u.code,
      source: u.source ?? null,
    })) ?? null
  );
}

function mapEnrichedRun(r: EnrichedRunRow, canReadAgentInput: boolean): EnrichedRun {
  const snapshot = readResolvedConnections(r.run.resolvedConnections);
  return {
    ...runRowToWireDto(r.run),
    // Resolved input includes editor-imposed values. The placement's current locks
    // cannot protect historical values after an unlock or reinstall, so readers
    // without agents:read get no registered-agent input. Inline input is entirely
    // caller-provided. Storage remains complete for execution and server-side rerun.
    input: canReadAgentInput || r.packageEphemeral === true ? r.run.input : null,
    user_name: r.userName ?? null,
    end_user_name: r.endUserName ?? null,
    api_key_name: r.apiKeyName ?? null,
    schedule_name: r.scheduleName ?? null,
    model_connection_label: r.run.modelConnectionLabel ?? null,
    run_size: r.run.runSize ?? null,
    connections_used: projectConnectionsUsed(snapshot),
    integrations_unbound: projectIntegrationsUnbound(r.run.integrationsUnbound, r.run.id),
    package_ephemeral: r.packageEphemeral ?? false,
    unread: r.unread,
    // INPUT = distinct `appfile://` ids referenced in the run's persisted
    // input JSON (extractFileIds dedupes + tolerates null); OUTPUT =
    // files produced by the run (subquery column above).
    file_counts: {
      input: extractFileIds(r.run.input).length,
      output: Number(r.outputFileCount),
    },
  };
}

// --- Runs ---

/** An open Drizzle transaction handle (same query surface as `db`). */
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function nextRunNumber(
  executor: Db | DbTx,
  scope: SpaceScope,
  packageId: string,
): Promise<number> {
  const [maxRow] = await executor
    .select({ maxNum: max(runs.runNumber) })
    .from(runs)
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(runs.packageId, packageId)],
      }),
    );
  return (maxRow?.maxNum ?? 0) + 1;
}

/**
 * Serialize `run_number` allocation per (org, space, package) with a
 * transaction-scoped Postgres advisory lock. Without it, two concurrent runs
 * of the same package both `SELECT max(run_number)+1`, read the same value and
 * insert colliding numbers (READ COMMITTED lets neither see the other's
 * uncommitted row). The lock forces the second max+insert to wait for the
 * first to commit, so it observes the freshly inserted row. Released
 * automatically at transaction end.
 *
 * The key interpolates `scope.orgId` / `scope.spaceId` WITHOUT `?? ""`
 * defaults, and that is safe rather than merely type-correct. `hashtext()`
 * takes an untyped literal, so a caller that slipped an `undefined` past the
 * type system would hash the nine characters `undefined` — a DIFFERENT lock,
 * silently, with nothing raised anywhere. Nothing can: `SpaceScope`
 * (`lib/scope.ts`) declares both fields as required `string`; its constructors
 * `getSpaceScope` / `getOrgScope` throw on a falsy value rather than return
 * one; no call site reaches `createRun` through an `as` cast or a JSON-parsed
 * object (every one threads `{ orgId, spaceId }` from `string`-typed pipeline
 * params); and the module contract (`PlatformServices` in
 * `@appstrate/core/module`) exposes no run-creation surface, so no out-of-tree
 * JS caller exists either. The same reasoning covers `orgRunConcurrencyLockKey`
 * below. If a dynamically-typed caller is ever added, a defined-key guard has
 * to land WITH it.
 */
async function acquireRunNumberLock(tx: DbTx, scope: SpaceScope, packageId: string): Promise<void> {
  const lockKey = `run_number:${scope.orgId}:${scope.spaceId}:${packageId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`);
}

/**
 * Advisory-lock key serializing per-org run admission. Single-sourced so
 * every party that must serialize against admission (`enforceOrgConcurrencyCap`
 * below, `deletePackageRuns` below, `deleteOrganization`) derives the exact
 * same key.
 *
 * LOCK ORDER — this advisory key is the OUTERMOST lock of the run-admission /
 * run-teardown family, and every transaction that takes it takes it FIRST:
 *
 *   run_concurrency:<org>  →  organizations row  →  packages row  →  files rows
 *                          →  run_number:<org>:<space>:<package>
 *
 * (Each participant takes the subset it needs, never a different order.)
 *
 * The order is not cosmetic: `createRun` locks its input `files` rows, and
 * `deletePackageRuns` / `deleteOrganization` lock `files` while holding this
 * key. An agent output published by run A can be fed to run B as
 * `appfile://…` (see `services/input-parser.ts`), so both parties really do
 * meet on the same file row — `createRun` acquiring the key AFTER its file
 * lock was an ABBA cycle Postgres resolves with `40P01` and a 500 on one side.
 *
 * `organizations` before `files` is the same order every file write and every
 * parent cascade already uses — see `detachOrDeleteContainedFiles` in
 * `services/files.ts`, which documents that half.
 */
export function orgRunConcurrencyLockKey(orgId: string): string {
  return `run_concurrency:${orgId}`;
}

/**
 * Atomic per-org concurrency reservation. The shared preflight gate
 * (`run-preflight-gates.ts`) does a fast count-based pre-check that rejects
 * most over-cap launches BEFORE the ~1.75s pipeline work, but that check is
 * not atomic: two launches can both read `count < cap` in the window between
 * the gate and the run INSERT (~1.75s later) and overshoot the cap.
 *
 * This runs inside `createRun`'s transaction, immediately before the INSERT,
 * under a per-org transaction-scoped advisory lock — so the count and the
 * insert are atomic w.r.t. other concurrent admissions for the same org. The
 * lock serializes admission per org; the cap therefore holds exactly. Throws a
 * 429 `org_run_concurrency_exceeded` (same code the gate surfaces) when at cap.
 *
 * An uninitialized run-limits registry throws through, it does NOT open the
 * gate: this is the authoritative enforcement (the preflight pre-check is
 * explicitly non-atomic), so swallowing that throw silently uncapped the org
 * for the whole INSERT. The peer read in `run-preflight-gates.ts` lets the same
 * throw propagate; a caller that reaches either without `initRunLimits()` has a
 * boot-ordering bug, not a run to admit.
 */
async function enforceOrgConcurrencyCap(tx: DbTx, scope: SpaceScope): Promise<void> {
  const cap = getPlatformRunLimits().max_concurrent_per_org;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${orgRunConcurrencyLockKey(scope.orgId)})::bigint)`,
  );
  await refuseReservedForDeletion(tx, scope.orgId);
  const [row] = await tx
    .select({ active: count() })
    .from(runs)
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        extra: [inArray(runs.status, [...activeRunStatusValues])],
      }),
    );
  if ((row?.active ?? 0) >= cap) {
    throw new ApiError({
      status: 429,
      code: "org_run_concurrency_exceeded",
      title: "Org Run Concurrency Exceeded",
      detail: `Organization concurrent run limit reached (${cap}). Wait for in-flight runs to complete.`,
    });
  }
}

/**
 * Is this organization's deletion reserved (`organizations.deleting_at`)?
 * Exact under the per-org admission lock; the proxy and chat seams read
 * unlocked and may admit one call that races the stamp.
 */
export async function isOrgDeletionReserved(
  executor: DbTx | typeof db,
  orgId: string,
): Promise<boolean> {
  const [org] = await executor
    .select({ deletingAt: organizations.deletingAt })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return org?.deletingAt != null;
}

/** The refusal every admission seam answers a reserved organization with. */
export function orgDeletingError(): ApiError {
  return new ApiError({
    status: 409,
    code: "org_deleting",
    title: "Organization Is Being Deleted",
    detail: "This organization is being deleted; no new work can be admitted.",
  });
}

/**
 * Refuse admission into an organization whose deletion is reserved. Called by
 * every seam that admits metered usage: work admitted after the reservation is
 * cascade-deleted with the org, taking its unread `llm_usage` rows with it.
 */
export async function refuseReservedForDeletion(
  executor: DbTx | typeof db,
  orgId: string,
): Promise<void> {
  if (await isOrgDeletionReserved(executor, orgId)) throw orgDeletingError();
}

interface CreateRunParams {
  id: string;
  packageId: string;
  actor: Actor | null;
  input: Record<string, unknown> | null;
  /**
   * Existing durable files referenced by the run input, locked, revalidated in
   * the org (each in its own space) and linked to the new run in the run
   * INSERT's transaction: either every input file is linked, or no run is
   * created. A link protects a file of the run's own space only.
   */
  consumedFileIds?: string[];
  scheduleId?: string;
  versionLabel?: string;
  versionRef?: string;
  proxyLabel?: string;
  modelLabel?: string;
  modelSource?: ModelPayer;
  /** The model the run launched with — see `runs.model_id`. */
  modelId: string | null;
  /** Who serves the run's inference — see `runs.inference_route`. Null on a remote-origin run. */
  inferenceRoute: InferenceRoute | null;
  /**
   * Per-1M-token rates the run is launched with (the `MODEL_COST` the container
   * receives). Persisted so the runner's ledger row — whose `cost` the container
   * computes — is classified against a platform-side fact rather than the
   * container's word. Absent/null = the model resolved no pricing.
   */
  modelCost?: ModelCost | null;
  /** Effective generation controls and the raw invocation layer. */
  generationConfig?: ModelGenerationSettings | null;
  generationConfigOverride?: ModelGenerationSettings | null;
  apiKeyId?: string;
  /** Snapshot of the agent's @scope (e.g. "@acme") at run creation. */
  agentScope?: string | null;
  /** Snapshot of the agent's display name (manifest.display_name ?? name). */
  agentName?: string | null;
  /**
   * Per-run dependency version overrides — the `{ "@scope/name":
   * "draft" | "<spec>" }` map the caller passed on the run trigger (or a
   * schedule froze). Persisted verbatim on `runs.dependency_overrides` as the
   * audit trail so a run that consumed draft bytes is never mistaken for a
   * reproducible one. Null when the run resolved the manifest pins verbatim.
   */
  dependencyOverrides?: Record<string, string> | null;
  /**
   * Which runner drives this run. Platform-origin runs execute in a
   * server-managed Docker container; remote-origin runs execute on the
   * caller's host. Both speak the same HMAC-signed event protocol.
   */
  runOrigin?: "platform" | "remote";
  /** AES-256-GCM ciphertext of the per-run sink secret (via `@appstrate/connect`). */
  sinkSecretEncrypted?: string;
  /** Hard expiry beyond which `/events` rejects. Required when a sink is open. */
  sinkExpiresAt?: Date;
  /** Runner-provided execution environment metadata (os, cli version, git sha, ...). */
  contextSnapshot?: Record<string, unknown>;
  /**
   * Human-friendly runner label (e.g. CLI host, GitHub Action workflow id).
   * Resolved by `lib/runner-context.ts` from the request headers + auth
   * context and stamped on the run row at INSERT — denormalized so the
   * label survives session revocation and device rename.
   */
  runnerName?: string | null;
  /**
   * Free-form runner classifier driving the dashboard icon (`cli`,
   * `github-action`, …). Resolved alongside `runnerName`.
   */
  runnerKind?: string | null;
  /**
   * Caller's per-integration override sets, persisted verbatim on `runs.connection_overrides`
   * (audit + replay); the run-override layer at kickoff. Null when the run used
   * defaults verbatim.
   */
  connectionOverrides?: ConnectionOverrides | null;
  resolvedConnections?: ResolvedConnectionMap | null;
  /** Why each `[]` of {@link resolvedConnections} is unbound; omit when no resolution ran. */
  integrationsUnbound?: RunIntegrationUnbound[];
  /**
   * Snapshot of each declared integration's resolved manifest version at
   * kickoff. Persisted on `runs.resolved_integration_versions` so the
   * runtime credential path reads the SAME version the spawn resolver used.
   */
  resolvedIntegrationVersions?: Record<
    string,
    { version: string | null; source: "version" | "draft" | "system" }
  > | null;
  /**
   * `model_provider_credentials.id` snapshotted at run creation. Pinned
   * here so the OAuth model token resolver can reject any other
   * credentialId requested via the run's signed token. Set only for
   * platform-origin runs whose model resolves to an OAuth provider.
   */
  modelCredentialId?: string | null;
  /** That connection's label at launch (`runs.model_connection_label`). */
  modelConnectionLabel?: string | null;
  /** The size the run's plan was sized to at launch (`runs.run_size`); NULL = not recorded. */
  runSize?: RunSize | null;
  /** The member whose own credential pays the run: see `runs.payer_user_id`. */
  payerUserId?: string | null;
}

export async function createRun(scope: SpaceScope, params: CreateRunParams): Promise<void> {
  const { id, packageId, actor, input } = params;

  await db.transaction(async (tx) => {
    // FIRST statement, before any row lock: the per-org admission key is the
    // outermost lock of this family and the run-teardown paths take it before
    // they touch `files` — see {@link orgRunConcurrencyLockKey} for the one
    // order every participant follows. Taking it after the file lock below is
    // what made this transaction the ABBA half of a `40P01` against
    // `deletePackageRuns` (an agent output of one run is a legal
    // `appfile://` input to the next).
    //
    // The file lock's invariant is untouched by the move: it still precedes
    // the `file_links` INSERT below, in this same transaction, held for the
    // rest of it — so deletion still cannot slip between validation and the
    // link. Only the ORDER of two independent acquisitions changed. One
    // visible consequence, deliberate: a request that is both over-cap and
    // references a deleted file now answers 429 instead of 409.
    await enforceOrgConcurrencyCap(tx, scope);

    // Take the run FK's lock before file locks. If deletion won during preflight, refuse
    // this launch. A version deletion takes FOR UPDATE on this same package, so a pinned
    // version checked after the lock cannot disappear before the pending run commits.
    const [agent] = await tx
      .select({ source: packages.source })
      .from(packages)
      .where(and(eq(packages.id, packageId), orgOrSystemFilter(scope.orgId)))
      .for("key share");
    if (!agent) throw notFound(`Agent '${packageId}' no longer exists`);
    if (
      params.versionRef &&
      params.versionRef !== VERSION_SELECTOR_DRAFT &&
      agent.source !== "system"
    ) {
      const [version] = await tx
        .select({ id: packageVersions.id })
        .from(packageVersions)
        .where(
          and(
            eq(packageVersions.packageId, packageId),
            eq(packageVersions.version, params.versionRef),
          ),
        );
      if (!version)
        throw notFound(`Version '${params.versionRef}' of '${packageId}' no longer exists`);
    }

    const consumedFileIds = [...new Set(params.consumedFileIds ?? [])];
    if (consumedFileIds.length > 0) {
      // Org-scoped, not space-scoped: an input resolves in its file's own space
      // (`resolveFilesAcrossSpaces`), which may be another than the run's.
      const available = await tx
        .select({ id: files.id })
        .from(files)
        .where(and(inArray(files.id, consumedFileIds), eq(files.orgId, scope.orgId)))
        .for("update");
      if (available.length !== consumedFileIds.length) {
        throw conflict(
          "file_unavailable",
          "One or more input files were deleted before the run could be created",
        );
      }
    }

    // Last of the admission locks: `run_number` is per (org, space, package) and
    // nothing outside this file takes it, but it is still acquired after the
    // per-org key so the two are always seen in the same order.
    await acquireRunNumberLock(tx, scope, packageId);
    const runNumber = await nextRunNumber(tx, scope, packageId);

    await tx.insert(runs).values({
      id,
      packageId,
      userId: actor?.type === "user" ? actor.id : null,
      endUserId: actor?.type === "end_user" ? actor.id : null,
      orgId: scope.orgId,
      status: "pending",
      input,
      startedAt: new Date(),
      scheduleId: params.scheduleId,
      versionLabel: params.versionLabel,
      versionRef: params.versionRef ?? "draft",
      proxyLabel: params.proxyLabel,
      modelLabel: params.modelLabel,
      modelSource: params.modelSource,
      modelId: params.modelId,
      inferenceRoute: params.inferenceRoute,
      modelCost: params.modelCost ?? null,
      generationConfig:
        params.generationConfig == null
          ? null
          : modelGenerationSettingsSchema.parse(params.generationConfig),
      generationConfigOverride:
        params.generationConfigOverride == null
          ? null
          : modelGenerationSettingsSchema.parse(params.generationConfigOverride),
      spaceId: scope.spaceId,
      apiKeyId: params.apiKeyId,
      runNumber,
      agentScope: params.agentScope ?? null,
      agentName: params.agentName ?? null,
      ...(params.dependencyOverrides !== undefined
        ? { dependencyOverrides: params.dependencyOverrides }
        : {}),
      runOrigin: params.runOrigin ?? "platform",
      ...(params.sinkSecretEncrypted !== undefined
        ? { sinkSecretEncrypted: params.sinkSecretEncrypted }
        : {}),
      // The startup-phase ceiling rides with the sink: the watchdog's two
      // predicates read the same row, so every row the sweep can reach must
      // carry a deadline. Derived here (not caller-supplied) so no creation
      // path can forget it or widen it — one env knob, one meaning, every
      // topology.
      ...(params.sinkExpiresAt !== undefined
        ? {
            sinkExpiresAt: params.sinkExpiresAt,
            bootDeadlineAt: new Date(Date.now() + getEnv().RUN_BOOT_DEADLINE_SECONDS * 1000),
          }
        : {}),
      ...(params.contextSnapshot !== undefined ? { contextSnapshot: params.contextSnapshot } : {}),
      runnerName: params.runnerName ?? null,
      runnerKind: params.runnerKind ?? null,
      modelCredentialId: params.modelCredentialId ?? null,
      modelConnectionLabel: params.modelConnectionLabel ?? null,
      runSize: params.runSize ?? null,
      payerUserId: params.payerUserId ?? null,
      ...(params.connectionOverrides !== undefined
        ? { connectionOverrides: params.connectionOverrides }
        : {}),
      ...(params.resolvedConnections !== undefined
        ? { resolvedConnections: params.resolvedConnections }
        : {}),
      ...(params.integrationsUnbound !== undefined
        ? { integrationsUnbound: params.integrationsUnbound }
        : {}),
      ...(params.resolvedIntegrationVersions !== undefined
        ? { resolvedIntegrationVersions: params.resolvedIntegrationVersions }
        : {}),
    });

    if (consumedFileIds.length > 0) {
      await tx
        .insert(fileLinks)
        .values(
          consumedFileIds.map((fileId) => ({
            fileId,
            consumerRunId: id,
            // Tenant column, enforced by the two composite FKs on
            // `file_links`: the file AND the consuming run must both
            // belong to this org, so a cross-tenant link — which would block the
            // victim org from ever deleting its own file — cannot be written.
            orgId: scope.orgId,
          })),
        )
        .onConflictDoNothing();
    }
  });
}

/**
 * Create a run record that is immediately failed (preflight error).
 * Single INSERT with status=failed — triggers one pg_notify for realtime — and
 * its read state with it, like any finished run.
 */
export async function createFailedRun(
  scope: SpaceScope,
  id: string,
  packageId: string,
  actor: Actor | null,
  error: string,
  scheduleId?: string,
  agentDenorm?: { scope?: string | null; name?: string | null },
): Promise<void> {
  const now = new Date();

  await db.transaction(async (tx) => {
    await acquireRunNumberLock(tx, scope, packageId);
    const runNumber = await nextRunNumber(tx, scope, packageId);

    await tx.insert(runs).values({
      id,
      packageId,
      userId: actor?.type === "user" ? actor.id : null,
      endUserId: actor?.type === "end_user" ? actor.id : null,
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      status: "failed",
      input: null,
      error,
      startedAt: now,
      completedAt: now,
      duration: 0,
      scheduleId,
      runNumber,
      agentScope: agentDenorm?.scope ?? null,
      agentName: agentDenorm?.name ?? null,
    });
    // Born terminal, so it never reaches `finalizeRun`: record it here.
    await recordRunFinished(scope, id, tx);
  });
}

export async function updateRun(
  scope: SpaceScope,
  id: string,
  updates: {
    status?: string;
    tokenUsage?: Record<string, unknown>;
  },
  executor: Db = db,
): Promise<void> {
  const set: Record<string, unknown> = {};

  if (updates.status !== undefined) set.status = updates.status;
  if (updates.tokenUsage !== undefined) set.tokenUsage = updates.tokenUsage;

  // Monotone status invariant, enforced in the WHERE (not read-then-write):
  // a run that reached a terminal status (success|failed|timeout|cancelled)
  // can never be flipped back to an active one. Without this guard a late
  // "flip to running" (e.g. event ingestion racing finalize) would resurrect
  // a finished run. Terminal → terminal updates stay allowed; only updates
  // that SET an active status are constrained to rows still active.
  const extra: SQL[] = [eq(runs.id, id)];
  if (
    updates.status !== undefined &&
    (activeRunStatusValues as readonly string[]).includes(updates.status)
  ) {
    extra.push(inArray(runs.status, [...activeRunStatusValues]));
  }

  await executor
    .update(runs)
    .set(set)
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra,
      }),
    );
}

/**
 * Record the run's checkpoint snapshot (`runs.checkpoint`) — the per-run copy
 * `getRecentRuns` serves to the next run, scoped to the run's org and space.
 */
export async function setRunCheckpoint(
  scope: SpaceScope,
  id: string,
  checkpoint: Record<string, unknown>,
): Promise<void> {
  await db
    .update(runs)
    .set({ checkpoint: toPgSafe(checkpoint) })
    .where(
      scopedWhere(runs, { orgId: scope.orgId, spaceId: scope.spaceId, extra: [eq(runs.id, id)] }),
    );
}

/**
 * Append an integration id to `runs.metadata.degraded_integrations[]` — the
 * record that a tool/api_call on that integration hit a terminal auth failure
 * (401/403 that survived the proxy's refresh+retry) during this run. Surfaced
 * in the run detail UI as a "reconnect" banner so a finished run shows the
 * degradation even when no one was watching the live `connection_update` badge.
 *
 * Atomic + idempotent via a single jsonb UPDATE: the `?` membership guard
 * makes a repeated report for the same integration a no-op, and concurrent
 * reports for DIFFERENT integrations on the same run cannot clobber each other
 * (`||` appends to whatever the row currently holds). Best-effort — never
 * throws into the caller; a metadata write must not break the refresh path.
 */
export async function recordRunDegradedIntegration(
  orgId: string,
  runId: string,
  integrationId: string,
): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE ${runs}
      SET metadata = jsonb_set(
        COALESCE(${runs.metadata}, '{}'::jsonb),
        '{degraded_integrations}',
        COALESCE(${runs.metadata} -> 'degraded_integrations', '[]'::jsonb)
          || to_jsonb(${integrationId}::text)
      )
      WHERE ${runs.id} = ${runId}
        AND ${runs.orgId} = ${orgId}
        AND NOT (COALESCE(${runs.metadata} -> 'degraded_integrations', '[]'::jsonb)
                 ? ${integrationId})
    `);
  } catch (err) {
    logger.warn("Failed to record degraded integration on run metadata", {
      runId,
      integrationId,
      error: getErrorMessage(err),
    });
  }
}

/**
 * Stamp `metadata.scope_requests[]` with the scopes a server asked for that a connection of the run
 * does not hold, `{ integration_id, connection_id, scopes }`: one entry per connection, replaced by
 * a later report (`scopes` is then the connection's whole standing demand). Best-effort, never throws.
 */
export async function recordRunScopeRequest(
  orgId: string,
  runId: string,
  request: { integrationId: string; connectionId: string; scopes: readonly string[] },
): Promise<void> {
  const entry = JSON.stringify({
    integration_id: request.integrationId,
    connection_id: request.connectionId,
    scopes: request.scopes,
  });
  try {
    await db.execute(sql`
      UPDATE ${runs}
      SET metadata = jsonb_set(
        COALESCE(${runs.metadata}, '{}'::jsonb),
        '{scope_requests}',
        COALESCE((
          SELECT jsonb_agg(kept)
          FROM jsonb_array_elements(COALESCE(${runs.metadata} -> 'scope_requests', '[]'::jsonb)) AS kept
          WHERE kept ->> 'connection_id' <> ${request.connectionId}
        ), '[]'::jsonb) || ${entry}::jsonb
      )
      WHERE ${runs.id} = ${runId}
        AND ${runs.orgId} = ${orgId}
    `);
  } catch (err) {
    logger.warn("Failed to record scope request on run metadata", {
      runId,
      error: getErrorMessage(err),
    });
  }
}

/** Unavailable tools kept per integration on a run: a report past it is cut, not refused. */
const MAX_UNAVAILABLE_TOOLS_PER_INTEGRATION = 50;

/**
 * Stamp `metadata.unavailable_tools[]` with the tools the run selected and could not expose,
 * `{ integration_id, name, reason }` each (the whole list, whatever integrations it names, in one
 * update), so the finished run says why a tool was missing. Same atomic append and dedupe as
 * {@link recordRunDegradedIntegration}, keyed by integration and tool name; an integration keeps at
 * most {@link MAX_UNAVAILABLE_TOOLS_PER_INTEGRATION} entries over every report (the first listed
 * win, the cap is applied in SQL). The run is the organization's: another's is never touched.
 * Best-effort: never throws into the caller.
 */
export async function recordRunUnavailableTools(
  orgId: string,
  runId: string,
  tools: readonly { integrationId: string; name: string; reason: UnavailableToolReason }[],
): Promise<void> {
  if (tools.length === 0) return;
  const entries = tools.map(({ integrationId, name, reason }) => ({
    integration_id: integrationId,
    name,
    reason,
  }));
  try {
    await db.execute(sql`
      UPDATE ${runs}
      SET metadata = jsonb_set(
        COALESCE(${runs.metadata}, '{}'::jsonb),
        '{unavailable_tools}',
        COALESCE(${runs.metadata} -> 'unavailable_tools', '[]'::jsonb) || COALESCE((
          SELECT jsonb_agg(ranked.e ORDER BY ranked.ord)
          FROM (
            SELECT fresh.e, fresh.ord,
              row_number() OVER (PARTITION BY fresh.e ->> 'integration_id' ORDER BY fresh.ord) AS rn
            FROM (
              SELECT DISTINCT ON (t.e ->> 'integration_id', t.e ->> 'name') t.e, t.ord
              FROM jsonb_array_elements(${JSON.stringify(entries)}::jsonb) WITH ORDINALITY AS t(e, ord)
              WHERE NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(COALESCE(${runs.metadata} -> 'unavailable_tools', '[]'::jsonb)) AS seen
                WHERE seen ->> 'integration_id' = t.e ->> 'integration_id'
                  AND seen ->> 'name' = t.e ->> 'name'
              )
              ORDER BY t.e ->> 'integration_id', t.e ->> 'name', t.ord
            ) AS fresh
          ) AS ranked
          WHERE ranked.rn <= GREATEST(${MAX_UNAVAILABLE_TOOLS_PER_INTEGRATION}::int - (
            SELECT count(*)
            FROM jsonb_array_elements(COALESCE(${runs.metadata} -> 'unavailable_tools', '[]'::jsonb)) AS kept
            WHERE kept ->> 'integration_id' = ranked.e ->> 'integration_id'
          ), 0)
        ), '[]'::jsonb)
      )
      WHERE ${runs.id} = ${runId}
        AND ${runs.orgId} = ${orgId}
    `);
  } catch (err) {
    logger.warn("Failed to record unavailable tools on run metadata", {
      runId,
      error: getErrorMessage(err),
    });
  }
}

/**
 * SQL boolean — is this ledger row something OTHER than the runner mirror of a
 * proxy-metered run? The single expression of the no-double-count rule, applied
 * by EVERY read of the ledger: the aggregate `runs.cost` read
 * ({@link computeRunSpend}) and the module-facing cursor read
 * ({@link listLlmUsage} / {@link getSettledFrontierId}).
 *
 * A remote-origin run whose inference flows through the system llm-proxy gets
 * BOTH per-call proxy rows (`source='proxy'`, each with `credential_source`
 * stamped) AND the runner's cumulative side-channel mirror row
 * (`source='runner'`, `credential_source IS NULL` — a remote run resolves no
 * platform model, so `runs.model_source` is NULL). Both describe the SAME spend,
 * so any consumer summing all rows counts that run twice. The rule: when a run
 * has proxy rows, its NULL-credential runner mirror is not a spend fact.
 *
 * A platform run's runner row carries a non-NULL `credential_source` (from
 * `runs.model_source`) and stays authoritative; a remote run with ONLY a runner
 * row (no proxy) keeps it; a detached row (`run_id IS NULL`) is never a mirror.
 *
 * Applying it in the SERVICE — rather than documenting it for consumers — is
 * deliberate: the cursor read is the platform's public metering surface
 * (`PlatformServices.usage.list`), and a consumer that forgot the filter
 * double-billed every remote run. The rule is now unskippable, and identical on
 * both read paths by construction.
 */
const notRunnerMirrorSql = sql<boolean>`NOT (
  ${llmUsage.source} = 'runner'
  AND ${llmUsage.credentialSource} IS NULL
  AND ${llmUsage.runId} IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM ${llmUsage} AS mirrored_proxy
    WHERE mirrored_proxy.run_id = ${llmUsage.runId}
      AND mirrored_proxy.org_id = ${llmUsage.orgId}
      AND mirrored_proxy.source = 'proxy'
  )
)`;

/**
 * Whether the platform LLM proxy serves a run's inference — and so writes its
 * ledger rows, leaving the runner none to report. `runs_proxy_route_has_model`
 * guarantees such a run has a pinned model.
 */
export function isServedByLlmProxy(run: { inferenceRoute: InferenceRoute | null }): boolean {
  return run.inferenceRoute === "proxy";
}

/** A run's attributable spend and how much of it is backed by real rates. */
interface RunSpend {
  /** Total attributable spend in USD. */
  costUsd: number;
  /**
   * Provenance of {@link costUsd} — the WORST of the contributing rows'
   * statuses. `null` when no contributing row carries one, never coerced to
   * `priced`.
   */
  pricingStatus: PricingStatus | null;
}

/**
 * Compute a run's total attributable spend from the unified `llm_usage` ledger
 * (proxy + runner rows), TOGETHER with the pricing provenance of that number.
 * Called by `finalizeRun` to cache the canonical `runs.cost` +
 * `runs.cost_pricing_status` at terminal time. This is the SINGLE read path for
 * aggregate run cost — no caller should SUM the ledger directly.
 * `credential_proxy_usage` is intentionally NOT summed: it holds no cost. When
 * the first metered integration ships, route its rows through `llm_usage` with
 * a new `source` enum value (e.g. `credential_proxy`) — that keeps the single
 * ledger invariant and avoids adding a redundant SUM here.
 *
 * Cost and status are ONE query, not two, and that is a correctness property
 * rather than an optimisation: a status computed over a different row set than
 * the cost it qualifies could mark a number `priced` on the strength of a row
 * that number does not contain. Sharing the `WHERE` makes the two structurally
 * inseparable. (It is also cheaper — one scan over the `(run_id)` index on a
 * path that runs at every finalize and at every throttled metric broadcast.)
 *
 * The runner mirror of a proxy-metered run is excluded from both aggregates via
 * the shared {@link notRunnerMirrorSql} predicate.
 *
 * The run-level verdict is the worst of the contributing rows — any `unpriced`
 * ⟹ unpriced, else any `partial` ⟹ partial, else `priced` — because it is
 * consumed as a confidence claim about the displayed total: one unpriced call
 * is enough to make that total an undercount, and averaging or majority-voting
 * would hide it. `null` when no row carries a status at all (a run finalized
 * before the column existed, or one that produced no ledger rows).
 *
 * `orgId` is mandatory: `llm_usage.run_id` alone is caller-suppliable on the
 * proxy path (`X-Run-Id`), so the aggregate must be structurally inseparable
 * from the tenant — a ledger row whose `org_id` doesn't match the run's org
 * must never inflate that run's cost (CRIT-07). The composite FK
 * `(run_id, org_id) → runs(id, org_id)` enforces the same invariant at the
 * DB level for new rows; this filter covers any pre-constraint legacy rows.
 */
export async function computeRunSpend(runId: string, orgId: string): Promise<RunSpend> {
  const [row] = await db
    .select({
      total: sql<string>`COALESCE(SUM(${llmUsage.costUsd}), 0)`,
      anyUnpriced: sql<boolean | null>`bool_or(${llmUsage.pricingStatus} = 'unpriced')`,
      anyPartial: sql<boolean | null>`bool_or(${llmUsage.pricingStatus} = 'partial')`,
      anyStatus: sql<boolean | null>`bool_or(${llmUsage.pricingStatus} IS NOT NULL)`,
    })
    .from(llmUsage)
    .where(and(eq(llmUsage.runId, runId), eq(llmUsage.orgId, orgId), notRunnerMirrorSql));

  return {
    costUsd: Number(row?.total ?? 0),
    pricingStatus: !row?.anyStatus
      ? null
      : row.anyUnpriced
        ? "unpriced"
        : row.anyPartial
          ? "partial"
          : "priced",
  };
}

/**
 * Minimal org-scoped attribution row for validating a caller-supplied run
 * reference (the llm-proxy / credential-proxy `X-Run-Id` header) against the calling principal
 * BEFORE any usage is recorded on it. Returns `null` for an unknown id and
 * for a run outside `orgId` — the caller must treat both identically (404)
 * so a foreign tenant's run id can't be probed for existence. Never use this
 * for reads that return run data to a client.
 */
export async function getRunAttribution(
  orgId: string,
  runId: string,
): Promise<{
  id: string;
  packageId: string | null;
  status: RunStatus;
  runOrigin: "platform" | "remote";
  modelSource: ModelPayer | null;
  spaceId: string;
  userId: string | null;
  endUserId: string | null;
  apiKeyId: string | null;
  /** The kickoff's connection snapshot — what a credential-proxy call naming this run may reach. */
  resolvedConnections: typeof runs.$inferSelect.resolvedConnections;
  /** The kickoff's frozen integration versions — what a credential-proxy call naming this run reads. */
  resolvedIntegrationVersions: typeof runs.$inferSelect.resolvedIntegrationVersions;
} | null> {
  const [row] = await db
    .select({
      id: runs.id,
      packageId: runs.packageId,
      status: runs.status,
      runOrigin: runs.runOrigin,
      modelSource: runs.modelSource,
      spaceId: runs.spaceId,
      userId: runs.userId,
      endUserId: runs.endUserId,
      apiKeyId: runs.apiKeyId,
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)))
    .limit(1);
  return row
    ? { ...row, resolvedConnections: readResolvedConnections(row.resolvedConnections) }
    : null;
}

/**
 * The in-flight run an `X-Run-Id` names: unknown, other-org and (with `spaceId`) other-space ids
 * are one 404, no existence probe; not `owner`'s (when set) is 403; finished is 400.
 */
export async function requireAttributableRun(input: {
  orgId: string;
  runId: string;
  spaceId?: string | null;
  owner?: Actor | null;
}): Promise<NonNullable<Awaited<ReturnType<typeof getRunAttribution>>>> {
  const { orgId, runId, spaceId, owner } = input;
  const run = await getRunAttribution(orgId, runId);
  if (!run || (spaceId && run.spaceId !== spaceId)) throw notFound(`run ${runId} not found`);
  if (owner && (owner.type === "user" ? run.userId : run.endUserId) !== owner.id) {
    throw forbidden("X-Run-Id does not reference a run of the calling actor");
  }
  if (!ACTIVE_RUN_STATUSES.has(run.status)) {
    throw invalidRequest(`run ${runId} is no longer active`, "X-Run-Id");
  }
  return run;
}

export async function getRecentRuns(
  scope: SpaceScope,
  packageId: string,
  actor: Actor | null,
  options: {
    limit?: number;
    fields?: RunHistoryField[];
    excludeRunId?: string;
  } = {},
): Promise<Record<string, unknown>[]> {
  const limit = options.limit ?? RUN_HISTORY_LIMIT_DEFAULT;
  const fields = options.fields ?? ["checkpoint"];

  const conditions = [
    eq(runs.packageId, packageId),
    eq(runs.orgId, scope.orgId),
    eq(runs.spaceId, scope.spaceId),
    eq(runs.status, "success"),
  ];
  // Actor isolation is mandatory — never leak cross-actor checkpoints.
  // Scheduled / system runs (`actor === null`) read the shared (actor-less)
  // bucket only: the branch always pushes a predicate. Leaving the null
  // branch predicate-less would read EVERY actor's successful runs for this
  // (org, space, package) — cross-actor checkpoint leakage (CRIT-14).
  if (actor) {
    conditions.push(actorFilter(actor, { userId: runs.userId, endUserId: runs.endUserId }));
  } else {
    conditions.push(isNull(runs.userId), isNull(runs.endUserId));
  }

  if (options.excludeRunId) {
    conditions.push(ne(runs.id, options.excludeRunId));
  }

  const rows = await db
    .select({
      id: runs.id,
      status: runs.status,
      startedAt: runs.startedAt,
      duration: runs.duration,
      checkpoint: runs.checkpoint,
      result: runs.result,
    })
    .from(runs)
    .where(and(...conditions))
    .orderBy(desc(runs.startedAt))
    .limit(limit);

  return rows.map((row) => {
    const entry: Record<string, unknown> = {
      id: row.id,
      status: row.status,
      date: toISO(row.startedAt),
      duration: row.duration,
    };
    if (fields.includes("checkpoint")) entry.checkpoint = row.checkpoint;
    if (fields.includes("result")) entry.result = row.result;
    return entry;
  });
}

/**
 * The given actor's most recent runs in a space (own runs only, newest
 * first) — feeds the `get_me` caller context. Unlike `getRecentRuns`
 * this spans all packages and all statuses (so failures surface), and returns a
 * minimal wire shape tuned for a model's context. Actor isolation
 * is mandatory: a user never sees another actor's runs.
 */
export async function listRecentForActor(
  scope: SpaceScope,
  actor: Actor | null,
  options: { limit?: number } = {},
): Promise<
  Array<{
    packageId: string;
    status: string;
    runNumber: number | null;
    started_at: string | null;
    error: string | null;
  }>
> {
  const limit = options.limit ?? 5;
  const conditions = [eq(runs.orgId, scope.orgId), eq(runs.spaceId, scope.spaceId)];
  if (actor) {
    conditions.push(actorFilter(actor, { userId: runs.userId, endUserId: runs.endUserId }));
  }

  const rows = await db
    .select({
      packageId: runs.packageId,
      status: runs.status,
      runNumber: runs.runNumber,
      startedAt: runs.startedAt,
      error: runs.error,
    })
    .from(runs)
    .where(and(...conditions))
    .orderBy(desc(runs.startedAt))
    .limit(limit);

  return (
    rows
      // Skip runs whose package was deleted (packageId set null on delete) —
      // there is nothing useful to reference in the prompt.
      .filter((row): row is typeof row & { packageId: string } => row.packageId != null)
      .map((row) => ({
        packageId: row.packageId,
        status: row.status,
        runNumber: row.runNumber,
        started_at: toISO(row.startedAt),
        // Only surface the error message for non-success runs.
        error: row.status === "success" ? null : (row.error ?? null),
      }))
  );
}

/**
 * The most recent run of `packageId`. `visibility` is the caller's run-read
 * predicate (`lib/run-visibility.ts`) — without `runs:read-all` the "last run"
 * an agent reports must be the caller's own, not whatever a colleague fired.
 */
export async function getLastRun(
  scope: SpaceScope,
  packageId: string,
  visibility: SQL | undefined,
) {
  const conditions = [
    eq(runs.packageId, packageId),
    eq(runs.orgId, scope.orgId),
    eq(runs.spaceId, scope.spaceId),
  ];
  if (visibility) conditions.push(visibility);

  const [row] = await db
    .select({
      id: runs.id,
      status: runs.status,
      startedAt: runs.startedAt,
      duration: runs.duration,
    })
    .from(runs)
    .where(and(...conditions))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  return row ?? null;
}

/**
 * Append a log entry for a run. Only org-scoped — `run_logs` is keyed on
 * `runId` (unique globally) + `orgId` only; no space column exists.
 * Callers that hold a `SpaceScope` can still pass it — `OrgScope` is the
 * structural supertype so `SpaceScope` flows through naturally. Message and
 * data are made Postgres-safe here, for every writer.
 */
export async function appendRunLog(
  scope: OrgScope,
  runId: string,
  type: string,
  event: string | null,
  message: string | null,
  data: Record<string, unknown> | null,
  level: "debug" | "info" | "warn" | "error" = "debug",
  executor: Db = db,
): Promise<number> {
  const [row] = await executor
    .insert(runLogs)
    .values({
      runId,
      orgId: scope.orgId,
      type,
      event,
      message: toPgSafe(message),
      data: toPgSafe(safeRunLogData(data)),
      level,
    })
    .returning({ id: runLogs.id });
  return row?.id ?? 0;
}

/**
 * Outcome of a boot-phase synthetic heartbeat.
 * - `bumped`         — the run is still booting (no guest events yet, sink
 *                      open, boot deadline not reached); `last_heartbeat_at`
 *                      was advanced.
 * - `guest-active`   — the guest has emitted at least one event; real
 *                      liveness has taken over, stop synthesising.
 * - `closed`         — the sink is closed (run finalised) or the run is gone.
 * - `deadline-passed`— the run blew its `boot_deadline_at` ceiling; the
 *                      attestation is over and the watchdog now owns this
 *                      row. Stop synthesising (continuing would keep a
 *                      wedged provisioning attempt alive forever).
 */
export type BootHeartbeatOutcome = "bumped" | "guest-active" | "closed" | "deadline-passed";

/**
 * Synthetic keep-alive for a run whose runner has not yet posted its first
 * sink event — the boot-window liveness signal every isolating backend uses
 * so the stall watchdog does not kill a slow-provisioning run before its
 * runner can report.
 *
 * Reuses the EXACT mechanism the watchdog reads: it bumps
 * `runs.last_heartbeat_at` on an OPEN-sink row (`sink_closed_at IS NULL`),
 * the same column `POST /events/heartbeat`, `PATCH /sink/extend` and event
 * ingestion touch. It is gated to `last_event_sequence = 0` so it only
 * fires during the pre-first-event boot window — once the runner reports,
 * real events keep the run alive and this returns `guest-active` to stop
 * the pump.
 *
 * The `boot_deadline_at` gate is what keeps the attestation honest: the
 * platform vouching for a run it is still provisioning must not be able to
 * vouch forever (a wedged Docker daemon, a daemon call that never returns).
 * Past the deadline the bump is refused and the startup-deadline predicate
 * in the watchdog finalises the row with an accurate error. The comparison
 * is unconditional: `> now` is NULL-rejecting, so a row with NO deadline is
 * not bumped either — and, because the disambiguation query below then finds
 * an open sink at sequence 0, it is reported as `"deadline-passed"`, which
 * `services/run-boot-heartbeat.ts` logs as "run blew its provisioning
 * deadline" about a run that never had one. That is accepted, not overlooked:
 * the state is unreachable. Every row this function can reach carries a
 * deadline — {@link createRun} stamps it in the same spread as
 * `sinkExpiresAt`, which both callers (`run-pipeline.ts`, `run-creation.ts`)
 * pass unconditionally — and the pump that calls this only ever names a run
 * THIS process is provisioning right now.
 *
 * That reach is also why this function and the watchdog read the column
 * differently, which is NOT an inconsistency: `run-watchdog.ts` keeps
 * `isNotNull(bootDeadlineAt)` in its predicate and a `?? 0` on the budget
 * because it sweeps EVERY open-sink row in the database, including rows a
 * previous release created; this function is only ever handed a run id by the
 * in-process pump for a run it is provisioning right now, so a row from an
 * older release can never be its argument.
 */
export async function recordBootHeartbeat(runId: string): Promise<BootHeartbeatOutcome> {
  const now = new Date();
  const bumped = await db
    .update(runs)
    .set({ lastHeartbeatAt: now })
    .where(
      and(
        eq(runs.id, runId),
        isNull(runs.sinkClosedAt),
        eq(runs.lastEventSequence, 0),
        gt(runs.bootDeadlineAt, now),
      ),
    )
    .returning({ id: runs.id });
  if (bumped.length > 0) return "bumped";

  // Nothing bumped — distinguish "runner is now reporting" from "deadline
  // blown" from "run closed / gone" so the caller knows whether to keep the
  // pump alive.
  const [row] = await db
    .select({ closed: runs.sinkClosedAt, seq: runs.lastEventSequence })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!row || row.closed !== null) return "closed";
  if (row.seq === 0) return "deadline-passed";
  return "guest-active";
}

/**
 * Active runs of this package in the requested space, or in the whole org.
 * Reads may apply the viewer's visibility. Mutation guards count every actor under their lock.
 */
async function countActiveRunsForPackage(
  handle: Db | DbTx,
  scope: OrgScope & { spaceId?: string },
  packageId: string,
  visibility?: SQL,
): Promise<number> {
  const conditions = [
    eq(runs.packageId, packageId),
    eq(runs.orgId, scope.orgId),
    inArray(runs.status, [...activeRunStatusValues]),
  ];
  if (scope.spaceId !== undefined) conditions.push(eq(runs.spaceId, scope.spaceId));

  if (visibility) conditions.push(visibility);

  const [row] = await handle
    .select({ count: count() })
    .from(runs)
    .where(and(...conditions));
  return row?.count ?? 0;
}

/**
 * Serialize a package mutation against run admission. A run INSERT takes FOR KEY SHARE on
 * this package through runs.package_id. FOR UPDATE waits for earlier admissions and holds later
 * ones until the mutation commits. The count must be a separate statement after that wait.
 */
export async function lockIdleAgent(tx: Db, scope: OrgScope, packageId: string): Promise<void> {
  await tx
    .select({ id: packages.id })
    .from(packages)
    .where(and(eq(packages.orgId, scope.orgId), eq(packages.id, packageId)))
    .for("update");
  const active = await countActiveRunsForPackage(tx, scope, packageId);
  if (active > 0) {
    throw conflict(
      "agent_in_use",
      `${active} run(s) still running for this agent, in this space or another space of the organization`,
    );
  }
}

export async function getRunningRunsForPackage(
  scope: SpaceScope,
  packageId: string,
  visibility?: SQL,
): Promise<number> {
  return countActiveRunsForPackage(db, scope, packageId, visibility);
}

/**
 * Single definition of "this container has live runs", for the DELETIONS that
 * must refuse while one is executing: an organization
 * (`reserveOrgDeletion` / `deleteOrganization`) and a space (`deleteSpace`).
 * Both cascade-drop `runs`/`run_logs`, so removing the parent while a run is
 * live rips the rows out from under a running container.
 *
 * ONE function, and one status set, because the pre-flight and the
 * in-transaction backstop of each deletion must agree exactly: a pre-flight
 * with a narrower set lets a caller past a check the transaction then refuses,
 * which is the precise failure the pre-flight exists to prevent (for the org,
 * after the destructive `onOrgDelete` handlers have already run).
 *
 * `handle` accepts the base client (pre-flight, own snapshot) or an open
 * transaction (backstop, seeing the transaction's locks). Omit `spaceId` for
 * the whole organization.
 */
export async function countInProgressRuns(
  handle: Db | DbTx,
  scope: OrgScope & { spaceId?: string },
): Promise<number> {
  const [row] = await handle
    .select({ inProgressCount: count() })
    .from(runs)
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        ...(scope.spaceId !== undefined ? { spaceId: scope.spaceId } : {}),
        extra: [inArray(runs.status, [...activeRunStatusValues])],
      }),
    );
  return row?.inProgressCount ?? 0;
}

/**
 * Count in-flight runs across ALL spaces in an org. Used by the
 * per-org concurrency limiter — genuinely org-scoped, no spaceId
 * filter. Signature stays org-scoped so the caller can't accidentally
 * scope it narrower.
 */
export async function getRunningRunCountForOrg(scope: OrgScope): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(runs)
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        extra: [inArray(runs.status, [...activeRunStatusValues])],
      }),
    );
  return row?.count ?? 0;
}

/**
 * Active runs per package across the spaces of `grants`, in one statement. Each
 * space counts the runs its own grant reads (`runReadCondition`) — without
 * that the count answers "someone else is running this", which is exactly
 * what `runs:read-all` gates.
 */
export async function getRunningRunCounts(
  orgId: string,
  grants: readonly SpaceGrant[],
  actor: Actor,
): Promise<Map<string, number>> {
  if (grants.length === 0) return new Map();
  const rows = await db
    .select({ packageId: runs.packageId, count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        inArray(runs.status, [...activeRunStatusValues]),
        runReadCondition(grants, actor),
      ),
    )
    .groupBy(runs.packageId);
  return countsByPackage(rows);
}

export async function getRun(scope: SpaceScope, id: string) {
  const conditions = [
    eq(runs.id, id),
    eq(runs.orgId, scope.orgId),
    eq(runs.spaceId, scope.spaceId),
  ];

  const [row] = await db
    .select({
      id: runs.id,
      status: runs.status,
      userId: runs.userId,
      endUserId: runs.endUserId,
      orgId: runs.orgId,
      packageId: runs.packageId,
      spaceId: runs.spaceId,
      // Raw input snapshot (file fields keep their `upload://` URIs) — read
      // by the `rerun_from` path to replay the same input on a new run.
      input: runs.input,
    })
    .from(runs)
    .where(and(...conditions))
    .limit(1);
  return row ?? null;
}

/**
 * Delete every run of `packageId` in `scope`, with their files and workspace
 * objects. Throws `conflict("run_in_progress")` when the package still has an
 * active run — checked INSIDE the transaction, under the per-org run-admission
 * advisory lock, so a run admitted concurrently cannot be deleted mid-flight.
 */
export async function deletePackageRuns(scope: SpaceScope, packageId: string): Promise<number> {
  // Enumeration, files teardown and the runs delete are ONE transaction,
  // opened by taking the run-admission lock and then the org row — the same
  // serialization point every file write takes (`createFileFromStream`) and the
  // same org-first order the organization / space / end-user cascades use.
  //
  // Splitting it (teardown, commit, delete) left a window in which a file
  // published by a still-live sidecar — or by an at-least-once retry of the
  // end-of-run publication sweep — landed on a run that had already been
  // enumerated. The runs delete then cascaded that fresh row away with NO outbox
  // job (bytes orphaned in the bucket) and NO counter decrement (the org
  // over-counted until the next daily reconcile). Under the org lock the two
  // serialize: either the publish commits first and we detach-or-delete it, or
  // it commits after and its FK insert fails against the deleted run, dropping
  // its own object.
  return db.transaction(async (tx) => {
    // FIRST statement: serialize against run admission, exactly as
    // `deleteOrganization` does (`createRun` takes this same per-org lock
    // before its count + INSERT). Without it the route's pre-check was the
    // only guard, and it is not transactional: a launch spends ~1.75s of
    // pipeline work before `createRun` inserts, so a delete arriving in that
    // window counts 0 running, then the INSERT commits, then this transaction's
    // SELECT sees the row and deletes it — the container keeps running with
    // live credentials against a run id that no longer exists. Acquiring it
    // before the org row keeps one lock order across both delete paths.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${orgRunConcurrencyLockKey(scope.orgId)})::bigint)`,
    );

    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId))
      .for("update")
      .limit(1);

    // Now that admission is held, "no active runs" is a fact for the rest of
    // this transaction rather than a stale reading. This is the ONLY check —
    // the route does not pre-check, because a non-transactional count that
    // the real guard has to repeat anyway is just a second place to drift.
    const active = await countActiveRunsForPackage(tx, scope, packageId);
    if (active > 0) {
      throw conflict("run_in_progress", `${active} run(s) still running`);
    }

    // Lock the parent package before enumerating its runs — same guard as the
    // space / end-user cascades, so a concurrent package delete cannot
    // interleave with this teardown.
    await tx
      .select({ id: packages.id })
      .from(packages)
      .where(eq(packages.id, packageId))
      .for("update")
      .limit(1);

    const runRows = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        scopedWhere(runs, {
          orgId: scope.orgId,
          spaceId: scope.spaceId,
          extra: [eq(runs.packageId, packageId)],
        }),
      );
    if (runRows.length === 0) return 0;
    const runIds = runRows.map((r) => r.id);

    // Files FIRST: the runs' FK cascade would otherwise destroy `files`
    // rows (and their `file_links`) a live consumer still needs, silently
    // amputating a rerun's inputs.
    await detachOrDeleteContainedFiles({ runIds, orgId: scope.orgId }, tx);

    // The workspace objects (bundle + manifest) are owned by the run row and
    // by nothing else, so once these rows go they are referenced by no
    // surviving row and no sweep can ever find them. Enqueue their deletion in
    // the SAME transaction — the outbox contract every other run-deleting path
    // already honours (`deleteSpace`, `deleteOrganization`); this one
    // simply never did, and leaked a bundle + input files per deleted run.
    await enqueueStorageDeletion(
      tx,
      runIds.flatMap((id) => runWorkspaceDeletionJobs(id, "package_runs_deleted")),
    );

    // Scoped to the SELECTed ids, not the package predicate: whatever the
    // enumeration missed is not deleted here, so nothing can be removed without
    // its files having gone through detach-or-delete. Admission is held above,
    // so a run cannot appear between the SELECT and this DELETE — the scoping
    // is what makes that independent of the lock rather than reliant on it.
    const deleted = await tx
      .delete(runs)
      .where(inArray(runs.id, runIds))
      .returning({ id: runs.id });
    return deleted.length;
  });
}

/** A row is whole, or reduced to the `?fields=` the caller selected (`id` always kept). */
type RunListPage = ListEnvelope<Partial<EnrichedRun>> & { total: number };

/**
 * The enriched page + total behind all run lists in this module. Module-private: a caller outside
 * builds its WHERE by hand, and a hand-built `runs` predicate is what the
 * `runs:read` visibility rule exists to keep out of the query.
 */
async function listRunsWithFilter(
  /** Where the cursor may be: the runs the caller reaches, so a run it cannot read is no pivot. */
  cursorScope: SQL,
  filter: SQL,
  page: { limit: number; startingAfter?: string },
  actor: Actor | null,
  /** Decided per row, by the row's space: a list may span spaces. */
  canReadAgentInput: (spaceId: string) => boolean,
  fields: ReadonlySet<string> | null,
): Promise<RunListPage> {
  const { limit, startingAfter } = page;
  const boundary = await olderThanTimestampCursor(
    runs.startedAt,
    runs.id,
    startingAfter,
    cursorScope,
  );
  const pageFilter = and(filter, boundary);
  // `total` counts the whole filtered list (not the part after the cursor); it
  // and the page are independent reads, issued concurrently. Both are
  // tenant-indexed; neither is a seq scan.
  const [countRows, rows] = await Promise.all([
    db
      .select({ count: count() })
      .from(runs)
      .leftJoin(packages, eq(packages.id, runs.packageId))
      .where(filter),
    db
      .select(enrichedRunSelect(actor, fields))
      .from(runs)
      .leftJoin(profiles, eq(runs.userId, profiles.id))
      .leftJoin(endUsers, eq(runs.endUserId, endUsers.id))
      .leftJoin(apiKeys, eq(runs.apiKeyId, apiKeys.id))
      .leftJoin(schedules, eq(runs.scheduleId, schedules.id))
      .leftJoin(packages, eq(packages.id, runs.packageId))
      .where(pageFilter)
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(limit + 1),
  ]);
  const [countRow] = countRows;

  const hasMore = rows.length > limit;
  const data = (hasMore ? rows.slice(0, limit) : rows).map((row) =>
    projectFields(mapEnrichedRun(row, canReadAgentInput(row.run.spaceId)), fields, ["id"]),
  );
  return { ...listResponse(data, { hasMore }), total: countRow?.count ?? 0 };
}

interface ScopedRunListOptions {
  limit?: number;
  startingAfter?: string;
  actor?: Actor | null;
  status?: RunStatus[];
  search?: string;
  /** Caller's run-read predicate (`runVisibilityFilter`); absent = no narrowing. */
  visibility?: SQL;
  canReadAgentInput?: boolean;
  fields?: ReadonlySet<string> | null;
}

function listScopedRuns(scope: SpaceScope, target: SQL, options: ScopedRunListOptions) {
  const reach = and(
    eq(runs.orgId, scope.orgId),
    eq(runs.spaceId, scope.spaceId),
    options.visibility,
  )!;
  return listRunsWithFilter(
    reach,
    and(reach, target, ...runListConditions(options))!,
    { limit: options.limit ?? 20, startingAfter: options.startingAfter },
    options.actor ?? null,
    () => options.canReadAgentInput ?? false,
    options.fields ?? null,
  );
}

export function listPackageRuns(
  scope: SpaceScope,
  packageId: string,
  options: ScopedRunListOptions = {},
) {
  return listScopedRuns(scope, eq(runs.packageId, packageId), options);
}

export function listScheduleRuns(
  scope: SpaceScope,
  scheduleId: string,
  options: ScopedRunListOptions = {},
) {
  return listScopedRuns(scope, eq(runs.scheduleId, scheduleId), options);
}

/**
 * Runs of `orgId` across the spaces of `grants`, paginated, with optional
 * kind / status / date / package / chat-session filters. Powers `GET /api/runs` (one
 * grant, the request's space) and `GET /api/orgs/{orgId}/runs` (one per space
 * the caller reaches): a space where the caller reads every run contributes
 * all of them, any other its actor's own (`runReadCondition`), and a row shows
 * its `input` when its space's grant reads agent content. No grant, no row.
 * Joins `packages.ephemeral` so the response carries the inline flag.
 */
export async function listGlobalRuns(
  orgId: string,
  grants: readonly SpaceGrant[],
  options: GlobalRunListFilters & { actor?: Actor | null } = {},
): Promise<RunListPage> {
  const {
    limit = 20,
    startingAfter,
    kind,
    status,
    startDate,
    endDate,
    chatSessionId,
    packageId,
    search,
    unread = false,
    ownOnly = false,
    spaceKind,
    spaceIds,
    fields = null,
    actor = null,
  } = options;

  const reach = and(eq(runs.orgId, orgId), runReadCondition(grants, actor, ownOnly))!;
  const conditions = [reach, ...runListConditions({ status, search })];
  if (unread) conditions.push(unreadRunCondition(actor));
  if (startDate) conditions.push(gte(runs.startedAt, startDate));
  if (endDate) conditions.push(lte(runs.startedAt, endDate));
  if (packageId) conditions.push(eq(runs.packageId, packageId));
  if (spaceKind) {
    // One more AND on top of the reach: it can only narrow. A personal space has an owner.
    const kindOfSpace = db
      .select({ id: spaces.id })
      .from(spaces)
      .where(
        and(
          eq(spaces.orgId, orgId),
          spaceKind === "personal" ? isNotNull(spaces.ownerUserId) : isNull(spaces.ownerUserId),
        ),
      );
    conditions.push(inArray(runs.spaceId, kindOfSpace));
  }
  // Same: an id outside the reach matches nothing the reach allows.
  if (spaceIds) conditions.push(inArray(runs.spaceId, spaceIds));
  if (chatSessionId) {
    conditions.push(eq(runs.chatSessionId, chatSessionId));
    conditions.push(
      actor?.type === "user"
        ? exists(
            db
              .select({ id: chatSessions.id })
              .from(chatSessions)
              .where(
                and(
                  eq(chatSessions.id, chatSessionId),
                  eq(chatSessions.orgId, orgId),
                  eq(chatSessions.userId, actor.id),
                ),
              ),
          )
        : sql`false`,
    );
  }

  // Kind filter via JOINed `packages.ephemeral`. After migration 0017, runs
  // can outlive their source package (`runs.package_id ON DELETE SET NULL`),
  // in which case the LEFT JOIN produces a NULL `packages.ephemeral`. We
  // treat orphaned runs as `kind=package` (they were never inline shadows
  // — inline shadows live in `@inline/*` and persist after their run, so a
  // NULL `packages.ephemeral` here means the source row was a real catalog
  // package that has since been deleted).
  if (kind === "inline") {
    conditions.push(eq(packages.ephemeral, true));
  } else if (kind === "package") {
    conditions.push(or(eq(packages.ephemeral, false), isNull(packages.ephemeral))!);
  }

  const agentInput = new Set(
    grants.filter((g) => readsAgentContent(g.permissions)).map((g) => g.spaceId),
  );
  return listRunsWithFilter(
    reach,
    and(...conditions)!,
    { limit, startingAfter },
    actor,
    (spaceId) => agentInput.has(spaceId),
    fields,
  );
}

/** Enrich one run under its space's grant. Mutation responses have already authorized the run. */
export async function getRunFull(
  orgId: string,
  grants: readonly SpaceGrant[],
  id: string,
  actor: Actor | null,
  visibility: SQL | undefined,
) {
  if (!grants.length) return null;
  const conditions = [
    eq(runs.id, id),
    eq(runs.orgId, orgId),
    inArray(
      runs.spaceId,
      grants.map((grant) => grant.spaceId),
    ),
    visibility,
  ];

  // `packages.draftManifest` + `draftContent` (the agent's full prompt) are
  // consumed ONLY by the inline branch below, so they are deliberately NOT in
  // this projection: every non-inline detail read — and the `?wait` long-poll,
  // which calls this twice — would otherwise drag the whole manifest jsonb and
  // the prompt text over the wire for nothing.
  const [row] = await db
    .select(enrichedRunSelect(actor))
    .from(runs)
    .leftJoin(profiles, eq(runs.userId, profiles.id))
    .leftJoin(endUsers, eq(runs.endUserId, endUsers.id))
    .leftJoin(apiKeys, eq(runs.apiKeyId, apiKeys.id))
    .leftJoin(schedules, eq(runs.scheduleId, schedules.id))
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(and(...conditions))
    .limit(1);

  if (!row) return null;

  // For inline runs, expose manifest + prompt directly (shadow package is
  // filtered from catalog endpoints so the UI can't fetch them separately).
  // After compaction, draftManifest is `{}` and draftContent is `""` — we
  // normalize both to null so the frontend can show "Details expired".
  const isInline = row.packageEphemeral === true;
  let inlineManifest: Record<string, unknown> | null = null;
  let inlinePrompt: string | null = null;
  if (isInline && row.run.packageId) {
    // Same reachability as the LEFT JOIN this replaces (the run is already
    // org+space scoped), with the tenant predicate restated on the package read
    // itself — org-owned shadow row or system package, never another tenant's.
    const [pkg] = await db
      .select({ manifest: packages.draftManifest, content: packages.draftContent })
      .from(packages)
      .where(and(eq(packages.id, row.run.packageId), orgOrSystemFilter(orgId)))
      .limit(1);
    const manifest = pkg?.manifest as Record<string, unknown> | null | undefined;
    inlineManifest = manifest && Object.keys(manifest).length > 0 ? manifest : null;
    inlinePrompt = pkg?.content ? pkg.content : null;
  }

  return {
    ...mapEnrichedRun(
      row,
      grants.some((g) => g.spaceId === row.run.spaceId && readsAgentContent(g.permissions)),
    ),
    inline_manifest: inlineManifest,
    inline_prompt: inlinePrompt,
  };
}

/**
 * Org-scoped run log read. Entries come back in insertion order (`id ASC`),
 * the only order any caller has ever wanted.
 *
 * `sinceId` returns rows with `id > sinceId`, the cursor used by the CLI's
 * polling loop in `runRemote`. Append-only `id` (BIGSERIAL) makes this a
 * stable monotonic cursor: callers track the last id they rendered and pass
 * it back, so each poll's payload size is bounded by the rows produced since
 * the previous poll instead of the run's full history.
 *
 * `minLevel` filters by minimum severity using the fixed `run_logs.level`
 * domain (`debug < info < warn < error`): `minLevel: "info"` returns
 * info/warn/error rows and skips the debug breadcrumbs. Implemented as an
 * `IN (...)` filter so the check constraint's domain stays the single
 * source of truth — no numeric severity column needed.
 *
 * Org-scoped by design — `run_logs` has no `spaceId` column, and
 * the object-args shape is the module-facing public contract. Space-scoped
 * callers must verify run ownership via `getRun(scope, runId)` first.
 */
export const RUN_LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
type RunLogLevel = (typeof RUN_LOG_LEVELS)[number];

export async function listRunLogs(args: {
  runId: string;
  orgId: string;
  /**
   * Page-size cap — ALWAYS applied. Defaults to 1000 when omitted so no
   * caller can accidentally pull an unbounded log history; page with
   * `sinceId` for longer runs.
   */
  limit?: number;
  sinceId?: number;
  minLevel?: RunLogLevel;
}) {
  const { runId, orgId, limit = 1000, sinceId, minLevel } = args;
  const filters = [eq(runLogs.runId, runId), eq(runLogs.orgId, orgId)];
  if (sinceId !== undefined) filters.push(gt(runLogs.id, sinceId));
  if (minLevel !== undefined && minLevel !== "debug") {
    filters.push(inArray(runLogs.level, RUN_LOG_LEVELS.slice(RUN_LOG_LEVELS.indexOf(minLevel))));
  }
  return await db
    .select()
    .from(runLogs)
    .where(and(...filters))
    .orderBy(runLogs.id)
    .limit(limit);
}

/**
 * Last structured payload the agent emitted through the `output` runtime
 * tool, read back from the `run_logs` row the `output.emitted` ingestion
 * path wrote (`type='result'`, `event='output'` — see `persistRunEvent`).
 *
 * WHY this read exists: `output` is persisted the moment it is emitted, but
 * `runs.result` is only written at finalize from the RunResult the runner
 * posts. Every platform-synthesised terminal (cancel, timeout, stall,
 * orphan sweep) therefore has to recover the deliverable from here, or it
 * drops a payload that is already on disk.
 *
 * Ordered by the append-only `run_logs.id` DESC: `output` has
 * replace-on-emit semantics, so the highest id is the payload the agent
 * last meant to deliver.
 *
 * Returns the raw JSONB value as `unknown` — the column's TS type is a
 * write-side assertion, not a runtime guarantee, so the caller narrows.
 * A row whose `data` is null reads back as `null` and MUST NOT be turned
 * into an empty object by the caller.
 *
 * Org-scoped like {@link listRunLogs} — `run_logs` has no `spaceId`
 * column; space-scoped callers verify run ownership separately.
 */
export async function readLastEmittedOutput(args: {
  runId: string;
  orgId: string;
}): Promise<unknown> {
  const [row] = await db
    .select({ data: runLogs.data })
    .from(runLogs)
    .where(
      and(
        eq(runLogs.runId, args.runId),
        eq(runLogs.orgId, args.orgId),
        eq(runLogs.type, "result"),
        eq(runLogs.event, "output"),
      ),
    )
    .orderBy(desc(runLogs.id))
    .limit(1);
  return row?.data ?? null;
}

/**
 * List all in-flight run IDs at server startup. The caller (boot) feeds
 * each id through `synthesiseFinalize` so the same lifecycle that fires
 * for clean termination (terminal log, onRunStatusChange) also
 * fires for runs that survived a server crash. Without that convergence, the
 * run stays non-terminal forever, so its cumulative runner ledger row never
 * settles — and a cursor consumer, which must never advance past an unsettled
 * row, would stall at that row and never process it or anything after it. The
 * synthesized finalize drives the run terminal, which settles the row so the
 * consumer can move on.
 *
 * Excludes runs a sibling instance is actively heartbeating: a run whose
 * `last_heartbeat_at` is within the watchdog stall threshold is being
 * driven by some live instance (this one or another), so finalizing it
 * here would terminate another instance's in-flight run. Only runs whose
 * heartbeat has already slipped past the stall threshold (the same cutoff
 * the watchdog uses to declare a runner stalled) are treated as orphans.
 *
 * ⚠️ Best-effort multi-instance guard only — heartbeat freshness cannot
 * distinguish "another instance owns this" from "this instance owns it but
 * crashed mid-run". Full multi-instance correctness requires a per-instance
 * `instance_id` column to attribute ownership; that is deferred.
 */
export async function listOrphanRunIds(): Promise<string[]> {
  const cutoff = new Date(Date.now() - getEnv().RUN_STALL_THRESHOLD_SECONDS * 1000);
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.status, [...activeRunStatusValues]), lt(runs.lastHeartbeatAt, cutoff)));
  return rows.map((r) => r.id);
}

/**
 * Of `runIds`, those this database records as terminal since before
 * `finishedBefore`. An id it does not know is NOT returned: absence is not
 * proof of anything (the run may belong to another instance's database).
 *
 * This is the ownership proof behind reclaiming a run's leftover workload
 * resources (`DockerOrchestrator.reapFinishedRuns`): a run this instance
 * recorded as finished needs none of them any more, whichever process
 * launched it.
 */
export async function listFinishedRunIds(
  runIds: readonly string[],
  finishedBefore: Date,
): Promise<string[]> {
  if (runIds.length === 0) return [];
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inArray(runs.id, [...runIds]),
        inArray(runs.status, [...terminalRunStatusValues]),
        lt(runs.completedAt, finishedBefore),
      ),
    );
  return rows.map((r) => r.id);
}

/** Default / max batch sizes for the cursor ledger read (plain clamp, internal service). */
const LLM_USAGE_LIST_DEFAULT_LIMIT = 500;
/**
 * The ceiling {@link listLlmUsage} clamps to, and the number the `usage.list`
 * module service therefore honours. It is a module-contract value:
 * `@appstrate/module-billing` sizes its reconciliation knobs against the same
 * number (`LEDGER_LIST_MAX_LIMIT`) and refuses to boot above it. The licence
 * boundary forbids either side importing the other's constant, so each pins
 * the number in its own unit tests (`test/unit/llm-usage-list-cap.test.ts`
 * here) — moving one without the other fails a test on that side.
 */
export const LLM_USAGE_LIST_MAX_LIMIT = 1000;

/** Terminal run statuses as a SQL value list, for the `settled` predicate. */
const terminalRunStatusSqlList = sql.join(
  terminalRunStatusValues.map((s) => sql`${s}`),
  sql`, `,
);

/**
 * SQL boolean — is this ledger row's `cost_usd` final? Proxy/chat rows are
 * immutable at insert (always settled); a runner row settles only once its run
 * reaches a terminal status, or its run row is gone (LEFT JOIN `runs` → NULL).
 * The `runs.id IS NULL` branch is live, not defensive: a runner row is DETACHED
 * to `run_id = NULL` when its run is deleted (FK ON DELETE SET NULL), and a
 * detached row's cost can no longer grow, so it is immediately final → billable.
 * Shared by the cursor read ({@link listLlmUsage}) and the settled-frontier
 * query ({@link getSettledFrontierId}) so the two definitions can never drift.
 * Both callers must LEFT JOIN `runs` on `llm_usage.run_id` for `runs.status` /
 * `runs.id` to resolve.
 */
const settledSql = sql<boolean>`(${llmUsage.source} <> 'runner' OR ${runs.status} IN (${terminalRunStatusSqlList}) OR ${runs.id} IS NULL)`;

/**
 * Cursor read into the append-only `llm_usage` ledger, ordered by serial `id`
 * ASC. Exposed to modules via `PlatformServices.usage.list` so a metering
 * consumer sweeps the canonical platform ledger by watermark instead of a
 * cross-module SQL join into `llm_usage`.
 *
 * `settled` (LEFT JOIN `runs`): proxy/chat rows are immutable at insert (always
 * settled); a runner row's `cost_usd` GROWS during its run (one cumulative row
 * per run) and only settles once the run reaches a terminal status — or its run
 * is deleted, which DETACHES the row to `run_id = NULL` (FK ON DELETE SET NULL);
 * a detached row can no longer grow, so it is final and swept normally, its
 * unswept spend preserved. A cursor consumer processes settled rows only and
 * never advances past the first unsettled row. `real_model` / `api` are NEVER
 * selected (server-side only).
 *
 * The runner MIRROR of a proxy-metered run is never returned
 * ({@link notRunnerMirrorSql}): its spend is already carried, per call, by the
 * proxy rows of the same run, so returning it would double-count for any
 * consumer that does not filter. Skipping those ids is safe for the cursor —
 * the batch is the next `limit` VISIBLE rows after `afterId`, so an empty batch
 * still means "caught up" — and it also keeps a long-running remote run's
 * unsettled mirror from pinning the frontier for rows nobody will ever bill.
 */
export async function listLlmUsage(args: {
  afterId?: number;
  limit?: number;
  credentialSource?: ModelPayer;
}): Promise<LlmUsageLedgerRow[]> {
  const afterId = args.afterId ?? 0;
  const limit = Math.min(
    Math.max(args.limit ?? LLM_USAGE_LIST_DEFAULT_LIMIT, 1),
    LLM_USAGE_LIST_MAX_LIMIT,
  );
  const rows = await db
    .select({
      id: llmUsage.id,
      orgId: llmUsage.orgId,
      costUsd: llmUsage.costUsd,
      source: llmUsage.source,
      runId: llmUsage.runId,
      chatSessionId: llmUsage.chatSessionId,
      credentialSource: llmUsage.credentialSource,
      pricingStatus: llmUsage.pricingStatus,
      settled: settledSql,
    })
    .from(llmUsage)
    .leftJoin(runs, eq(llmUsage.runId, runs.id))
    .where(
      and(
        gt(llmUsage.id, afterId),
        notRunnerMirrorSql,
        args.credentialSource ? eq(llmUsage.credentialSource, args.credentialSource) : undefined,
      ),
    )
    .orderBy(asc(llmUsage.id))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    orgId: r.orgId,
    costUsd: r.costUsd,
    source: r.source,
    contextType: r.runId ? "run" : r.chatSessionId ? "chat" : null,
    contextId: r.runId ?? r.chatSessionId ?? null,
    credentialSource: r.credentialSource,
    pricingStatus: r.pricingStatus,
    settled: r.settled,
  }));
}

/**
 * Highest `llm_usage.id` `N` such that EVERY row with id ≤ `N` is settled — the
 * only safe point at which a metering consumer may initialize its cursor
 * watermark at cutover. Exposed via `PlatformServices.usage.settledFrontier`.
 * Returns `MIN(unsettled id) − 1` when any unsettled row exists, else `MAX(id)`,
 * else 0 for an empty ledger.
 *
 * A plain `MAX(id)` would be unsafe: a runner row for an in-flight run gets its
 * serial `id` at the first metric event (a LOW id) but stays unsettled while its
 * cumulative cost grows, so a watermark at `MAX(id)` sits above it and drops its
 * usage forever once it settles. Stopping at the first unsettled row prevents
 * that. Single query: LEFT JOIN `runs` so {@link settledSql} resolves, then read
 * `MIN(id) FILTER (unsettled)` and `MAX(id)` together.
 *
 * Scoped to the rows {@link listLlmUsage} can actually return
 * ({@link notRunnerMirrorSql}) — a frontier computed over rows the consumer
 * never sees would either stall on an invisible unsettled mirror or sit above
 * ids that were skipped.
 */
export async function getSettledFrontierId(): Promise<number> {
  const [row] = await db
    .select({
      minUnsettled: sql<number | null>`MIN(${llmUsage.id}) FILTER (WHERE NOT ${settledSql})`,
      maxId: sql<number | null>`MAX(${llmUsage.id})`,
    })
    .from(llmUsage)
    .leftJoin(runs, eq(llmUsage.runId, runs.id))
    .where(notRunnerMirrorSql);
  const minUnsettled = row?.minUnsettled == null ? null : Number(row.minUnsettled);
  if (minUnsettled != null) return minUnsettled - 1;
  return row?.maxId == null ? 0 : Number(row.maxId);
}
