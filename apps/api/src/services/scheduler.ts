// SPDX-License-Identifier: Apache-2.0

import { nextScheduleVersion } from "../lib/schedule-version.ts";
import { createQueue } from "../infra/queue/index.ts";
import type { JobQueue, QueueJob } from "../infra/queue/index.ts";
import { getCache } from "../infra/index.ts";
import { and, eq, asc, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { prefixedId } from "@appstrate/db/ids";
import { schedules, runs, packages, type ScheduleDisabledReason } from "@appstrate/db/schema";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { actorRunSpaces } from "../lib/space-lookup.ts";
import { batchLoadScheduleEndUserNames, batchLoadUserNames } from "../lib/user-helpers.ts";
import { logger } from "../lib/logger.ts";
import type { ScheduleWireDto, EnrichedSchedule } from "@appstrate/shared-types";
import { createFailedRun } from "./state/runs.ts";
import { unreadRunCondition } from "./state/run-reads.ts";
import { emitEvent } from "../lib/modules/module-loader.ts";
import { prepareAndExecuteRun, resolveRunPreflight } from "./run-pipeline.ts";
import {
  extractRunAgentDenorm,
  getPackageDisplayName,
  orgOrSystemFilter,
} from "../lib/package-helpers.ts";
import { assertScheduleAgentActive } from "./space-packages.ts";
import { assertAssistantWrite, type AgentWriter } from "./assistant/lock.ts";
import { getPackageSettingsInForce, type PackageSettingsInForce } from "./package-settings.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { messageRefusal, parametersRefusal } from "./message-refusal.ts";
import { resolveParameters } from "./request-resolution.ts";
import { withoutLockedFields } from "@appstrate/core/input-resolution";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import {
  assertScheduleGovernanceUnchanged,
  isScheduleOwned,
  type ScheduleGovernance,
} from "./schedule-connections.ts";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { getPackage, packageExists } from "./package-catalog.ts";
import { resolveAgentRunVersion, versionRefOf } from "./agent-version-resolver.ts";
import type { LoadedPackage } from "../types/index.ts";
import { ApiError, conflict, internalError } from "../lib/errors.ts";
import {
  inTransaction,
  scopedWhere,
  failureMessage,
  type DbOrTx,
  type Tx,
} from "../lib/db-helpers.ts";
import { computeNextRun } from "../lib/cron.ts";
import { actorFromIds, type Actor } from "../lib/actor.ts";
import { runReadCondition } from "../lib/run-visibility.ts";
import type { SpaceGrant } from "../lib/permissions.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { setQueueDepthSource } from "@appstrate/core/telemetry";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { assertAssistantActor } from "./assistant/launch.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ScheduleJobData {
  scheduleId: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a Drizzle schedule row to the wire DTO. Universal DB-convention
 * fields (createdAt, *Id, userId) stay camelCase; domain-specific fields
 * use snake_case.
 */
export function toSchedule(row: typeof schedules.$inferSelect): ScheduleWireDto {
  return {
    id: row.id,
    packageId: row.packageId,
    userId: row.userId,
    endUserId: row.endUserId,
    orgId: row.orgId,
    spaceId: row.spaceId,
    name: row.name,
    enabled: row.enabled,
    disabled_reason: row.disabledReason,
    cron_expression: row.cronExpression,
    timezone: row.timezone,
    message: row.message,
    input: asRecordOrNull(row.input),
    generation_config_override: row.generationConfigOverride ?? null,
    model_id_override: row.modelIdOverride,
    version_override: row.versionOverride,
    connection_overrides: (row.connectionOverrides as ConnectionOverrides | null) ?? null,
    dependency_overrides: (row.dependencyOverrides as Record<string, string> | null) ?? null,
    last_run_at: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    next_run_at: row.nextRunAt ? row.nextRunAt.toISOString() : null,
    createdAt: row.createdAt!.toISOString(),
    updatedAt: row.updatedAt!.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// BullMQ queue & worker
// ---------------------------------------------------------------------------

const QUEUE_NAME = "schedules";

// The promise is memoised, not the resolved queue: the API serves schedule writes while
// `initScheduleWorker` is still starting, and two first callers must share one queue (a second
// in-memory queue would hold its own schedulers; a second BullMQ one would never be shut down).
let scheduleQueue: Promise<JobQueue<ScheduleJobData>> | null = null;

function getQueue(): Promise<JobQueue<ScheduleJobData>> {
  scheduleQueue ??= createQueue<ScheduleJobData>(QUEUE_NAME).catch((err) => {
    scheduleQueue = null;
    throw err;
  });
  return scheduleQueue;
}

/** Upsert a repeatable job scheduler for a schedule row. */
async function upsertScheduleJob(row: typeof schedules.$inferSelect): Promise<void> {
  await (
    await getQueue()
  ).upsertScheduler(
    row.id,
    { pattern: row.cronExpression, tz: row.timezone },
    { name: "execute-agent", data: { scheduleId: row.id } },
  );
}

/** Remove a repeatable job scheduler. */
async function removeScheduleJob(scheduleId: string): Promise<void> {
  await (await getQueue()).removeScheduler(scheduleId);
}

/** Remove disabled schedules' jobs. Best-effort: a surviving job's fire removes itself. */
export async function removeScheduleJobs(scheduleIds: readonly string[]): Promise<void> {
  for (const scheduleId of scheduleIds) {
    try {
      await removeScheduleJob(scheduleId);
    } catch (err) {
      logger.error("Failed to remove the job of a disabled schedule", {
        scheduleId,
        error: getErrorMessage(err),
      });
    }
  }
}

/**
 * Fire-time actor revalidation (CRIT-13). The schedule row only cascades on
 * user-ACCOUNT or org deletion — a member removed from the org keeps their
 * `user` row (multi-org), so their schedules would otherwise keep firing as
 * them. Re-checked on EVERY fire, which has no admission to pin the org role at
 * (RBAC spec §4.4).
 */
async function isScheduleActorValid(
  actor: Actor,
  orgId: string,
  spaceId: string,
): Promise<boolean> {
  return (await actorRunSpaces(actor, orgId, [spaceId])).has(spaceId);
}

function invalidScheduleActorReason(actor: Actor): string {
  return actor.type === "user"
    ? "its actor is not a member of this organization or cannot run agents in this space"
    : "its end-user actor does not exist in this space";
}

/**
 * The fire-time actor check, run when an armed schedule is written: an actor who could never fire
 * it is refused before any connection is resolved on their behalf.
 */
export async function assertScheduleActorValid(
  actor: Actor,
  orgId: string,
  spaceId: string,
): Promise<void> {
  if (!(await isScheduleActorValid(actor, orgId, spaceId))) {
    throw new ApiError({
      status: 400,
      code: "schedule_actor_invalid",
      title: "Invalid Request",
      detail: `Schedule refused: ${invalidScheduleActorReason(actor)}`,
      param: "actor",
    });
  }
}

/**
 * The row's `updated_at` is still the stamp a read saw. At the stamp's millisecond precision: a
 * `now()` default stores microseconds.
 */
function unchangedSince(updatedAt: string): SQL {
  return sql`date_trunc('milliseconds', ${schedules.updatedAt}) = ${updatedAt}::timestamptz`;
}

/**
 * A fire disabling its own schedule, as a compare-and-set on the row it read: its verdict judged
 * that row, so one written since (repaired, pruned by a connection delete, paused) stays as that
 * write left it, for the next tick to judge. Returns whether it disabled; only then is the job
 * removed.
 */
async function disableScheduleAtFire(
  row: Pick<typeof schedules.$inferSelect, "id" | "updatedAt">,
  reason: ScheduleDisabledReason,
): Promise<boolean> {
  const disabled = await db
    .update(schedules)
    .set({
      enabled: false,
      disabledReason: reason,
      nextRunAt: null,
      updatedAt: nextScheduleVersion,
    })
    .where(
      and(
        eq(schedules.id, row.id),
        // A schedule paused while this fire ran is not relabelled, whatever its stamp.
        eq(schedules.enabled, true),
        unchangedSince(row.updatedAt.toISOString()),
      ),
    )
    .returning({ id: schedules.id });
  if (disabled.length === 0) return false;
  await removeScheduleJobs([row.id]);
  return true;
}

/**
 * Same-instance in-flight guard: the set of schedule-fire occurrence keys this
 * process is currently executing. Prevents a second concurrent delivery of the
 * SAME occurrence on this instance from double-triggering (belt-and-suspenders
 * with the cross-instance {@link claimScheduleFire} marker below).
 */
const inFlightFires = new Set<string>();

/** How long a fire-claim marker lives — must outlive the job's retry window. */
const FIRE_CLAIM_TTL_SECONDS = 3600;

/**
 * Claim a schedule-fire occurrence exactly once across instances/restarts.
 * `fireKey` is `(scheduleId, fireAt)` — the BullMQ repeatable `job.id` encodes
 * the fire timestamp, so two deliveries (or a retry) of the same occurrence
 * share it. Returns `true` when THIS call won the claim (SET NX succeeded),
 * `false` when the occurrence was already fired. On a cache error we fail OPEN
 * (return `true`) — losing at-most-once dedup is preferable to silently
 * dropping a scheduled run.
 */
async function claimScheduleFire(fireKey: string): Promise<boolean> {
  try {
    const cache = await getCache();
    return await cache.set(`schedule-fired:${fireKey}`, "1", {
      nx: true,
      ttlSeconds: FIRE_CLAIM_TTL_SECONDS,
    });
  } catch (err) {
    logger.warn("Schedule fire-claim cache error, proceeding without dedup", {
      fireKey,
      error: getErrorMessage(err),
    });
    return true;
  }
}

/** Process a scheduled job. */
async function handleScheduleJob(job: QueueJob<ScheduleJobData>): Promise<void> {
  const { scheduleId } = job.data;

  // Idempotency key for this fire occurrence: (scheduleId, fireAt). The
  // repeatable job.id encodes the scheduled fire time, so duplicate deliveries
  // and BullMQ retries of the same occurrence collapse to one key.
  const fireKey = `${scheduleId}:${job.id}`;

  if (inFlightFires.has(fireKey)) {
    logger.warn("Schedule fire already in-flight on this instance, skipping duplicate", {
      scheduleId,
      jobId: job.id,
    });
    return;
  }
  inFlightFires.add(fireKey);
  try {
    // Cross-instance / cross-restart guard: claim the occurrence exactly once.
    // A duplicate delivery or a retry after the run was already triggered must
    // NOT create a second run. The claim runs only after the row is read, so a
    // failed read leaves the occurrence unconsumed and the job fails loudly.
    const claim = async () => {
      if (await claimScheduleFire(fireKey)) return true;
      logger.warn("Schedule fire already claimed, skipping duplicate", {
        scheduleId,
        jobId: job.id,
      });
      return false;
    };
    const fired = await triggerScheduledRun(scheduleId, claim);
    if (!fired) return;

    // The trigger may have disabled the schedule (`disableScheduleAtFire`), and a write may land
    // after its read, so the UPDATE itself decides: a nextRunAt only onto a row still enabled on
    // the cron it was computed from, else the concurrent writer's value stands. Bookkeeping only:
    // `updatedAt` is the write token of `updateSchedule`, so bumping it would 409 an overlapping
    // PATCH.
    const nextRun = computeNextRun(fired.cronExpression, fired.timezone);
    await db
      .update(schedules)
      .set({
        lastRunAt: new Date(),
        nextRunAt: sql`CASE WHEN ${schedules.enabled}
          AND ${schedules.cronExpression} = ${fired.cronExpression}
          AND ${schedules.timezone} = ${fired.timezone}
          THEN ${nextRun?.toISOString() ?? null}::timestamptz ELSE ${schedules.nextRunAt} END`,
      })
      .where(eq(schedules.id, scheduleId));
  } finally {
    inFlightFires.delete(fireKey);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** Sync enabled schedules into the queue, THEN start the worker: no fire reads stale job data. */
export async function initScheduleWorker(): Promise<void> {
  const queue = await getQueue();

  // Feed the observability queue-depth gauge. Stored unconditionally — the
  // gauge only pulls it when telemetry is enabled, otherwise it's never read.
  setQueueDepthSource(() => queue.count());

  const rows = await db.select().from(schedules).where(eq(schedules.enabled, true));

  let synced = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (!(await packageExists(row.packageId))) {
        logger.warn("Schedule references missing package, skipping", {
          scheduleId: row.id,
          packageId: row.packageId,
        });
        continue;
      }
      await upsertScheduleJob(row);
      synced++;
    } catch (err) {
      failed++;
      logger.error("Failed to sync schedule at boot, skipping", {
        scheduleId: row.id,
        packageId: row.packageId,
        error: getErrorMessage(err),
      });
    }
  }

  queue.process(
    async (job) => {
      await handleScheduleJob(job);
    },
    // IO-bound: concurrency is safe; the limiter is a global abuse backstop, not serialisation.
    { concurrency: 10, limiter: { max: 30, duration: 60_000 } },
  );

  if (synced > 0 || failed > 0) {
    logger.info("Schedule worker initialized", {
      schedulersSynced: synced,
      schedulersFailed: failed,
    });
  }
}

/**
 * Shutdown schedule worker and queue. Called when the process starts stopping, so it drains
 * nothing: a fire not yet started would only create a run the stop then cuts. BullMQ keeps such a
 * fire in Redis for the next process; the in-memory queue loses it, as it does at exit anyway.
 */
export async function shutdownScheduleWorker(): Promise<void> {
  const queue = await scheduleQueue?.catch(() => null);
  scheduleQueue = null;
  await queue?.shutdown(0);
  logger.info("Schedule worker stopped");
}

// ---------------------------------------------------------------------------
// Run trigger
// ---------------------------------------------------------------------------

/**
 * What a schedule holds, judged as the new request each of its fires makes: at its write, then at
 * each fire. Answers the parameters resolved, or the errors of their schema; any other refusal is
 * thrown.
 */
export function resolveScheduledRequest(
  agent: LoadedPackage,
  settings: PackageSettingsInForce,
  { message, input }: Pick<ScheduleWireDto, "message" | "input">,
) {
  const requested = { agent, settings };
  const refusal =
    messageRefusal(requested, { message: message ?? undefined, newRequest: true }) ??
    (message ? parametersRefusal(requested, { sendsParameters: true }) : null);
  if (refusal) throw refusal;
  return resolveParameters({
    inputSchema: agent.manifest.input?.schema,
    settings,
    overlay: { origin: "schedule input", values: input ?? undefined },
  });
}

/**
 * Fire one scheduled run from the schedule row, read now; any `ApiError` becomes a visible failed
 * run (`failSchedule()`), and a refusal over the schedule's own definition — an invalid actor, a
 * connection verdict (`isScheduleOwned`) — also disables the row this fire read
 * (`disableScheduleAtFire`).
 * Returns the cron the fire read, or `null` when the row is gone or disabled (its job is removed)
 * or `claim` refuses the occurrence. A failed read throws before `claim`, leaving the occurrence
 * unconsumed for the job's failure to report.
 */
export async function triggerScheduledRun(
  scheduleId: string,
  claim: () => Promise<boolean> = async () => true,
): Promise<Pick<typeof schedules.$inferSelect, "cronExpression" | "timezone"> | null> {
  const [row] = await db.select().from(schedules).where(eq(schedules.id, scheduleId)).limit(1);
  if (!row?.enabled) {
    logger.info("Schedule deleted or disabled since its job was armed, removing the job", {
      scheduleId,
    });
    await removeScheduleJobs([scheduleId]);
    return null;
  }
  if (!(await claim())) return null;

  const { packageId, orgId, spaceId, message } = row;
  // `package_schedules_exactly_one_actor` guarantees exactly one of the two ids.
  const actor = actorFromIds(row.userId, row.endUserId)!;
  const input = asRecordOrNull(row.input);
  const versionOverride = row.versionOverride ?? undefined;
  const dependencyOverrides = row.dependencyOverrides ?? null;

  // What a failed run row records of its agent, once it is loaded.
  let agentDenorm: ReturnType<typeof extractRunAgentDenorm> | undefined;

  /** Create a failed run record + emit onRunStatusChange so modules (webhooks, …) can notify. */
  async function failSchedule(error: string): Promise<void> {
    const runId = prefixedId("run");
    try {
      await createFailedRun(
        { orgId, spaceId },
        runId,
        packageId,
        actor,
        error,
        scheduleId,
        agentDenorm,
      );
      void emitEvent("onRunStatusChange", {
        orgId,
        runId,
        packageId,
        spaceId,
        status: "failed",
        extra: { error },
      });
    } catch (err) {
      logger.error("Failed to create failed schedule run record", {
        scheduleId,
        runId,
        error: getErrorMessage(err),
      });
    }
  }

  try {
    // Revalidate the actor BEFORE any preflight (CRIT-13); a refusal is a visible failed run.
    if (!(await isScheduleActorValid(actor, orgId, spaceId))) {
      logger.warn("Schedule actor is no longer valid — disabling schedule", {
        scheduleId,
        packageId,
        orgId,
        spaceId,
        actorType: actor.type,
        actorId: actor.id,
      });
      const refusal = invalidScheduleActorReason(actor);
      const disabled = await disableScheduleAtFire(row, "actor_invalid");
      await failSchedule(
        disabled ? `Schedule disabled: ${refusal}` : `Scheduled run refused: ${refusal}`,
      );
      return row;
    }

    const launchOverrides = toLaunchOverrides(row.connectionOverrides, "schedule_override");

    const draftAgent = await getPackage(packageId, orgId);
    if (!draftAgent) {
      logger.warn("Package not found, skipping schedule", { packageId, scheduleId });
      await failSchedule(`Package '${packageId}' not found`);
      return row;
    }
    // No version is resolved yet: only the name is the draft's to give.
    agentDenorm = { ...extractRunAgentDenorm(draftAgent), messageField: null };

    // EXECUTION gate, at FIRE time — not at create time. Whether a space runs a
    // package is a property of the SPACE and it can change after the schedule
    // was written, exactly like the integration activation the readiness pass
    // below already re-checks (`integration_not_active`). The authority
    // arguments that freeze the actor's draft rights and the connection
    // overrides do not apply: those are properties of the principal, settled
    // when they proved them. "Switch this agent off for a week" has to stop the
    // cron too, or deactivating is a cosmetic filter on the pages a human looks
    // at while the agent keeps running on the space's credentials and the
    // organization's LLM budget. Revoking the SHARE that placed it here has to
    // stop it for the same reason — the same predicate the three HTTP doors
    // ask, so the one caller nobody is watching is not the permissive one.
    //
    // A VISIBLE failed run, and the schedule left ARMED — the same channel as a
    // missing package below, deliberately not the invalid-actor channel, which
    // also disables the schedule: an actor who left the org is not coming back,
    // whereas switching the agent back on (or offering it again) must let the
    // next tick run it. The two refusals name their own cause: "not placed" and
    // "not active" are repaired by different acts, and a message that named the
    // wrong one would send the operator to the wrong page.
    const executionBlock = await agentExecutionBlock({ orgId, spaceId }, packageId);
    if (executionBlock) {
      logger.warn("Agent cannot execute in this space, skipping schedule", {
        scheduleId,
        packageId,
        orgId,
        spaceId,
        block: executionBlock,
      });
      await failSchedule(
        executionBlock === "not_placed"
          ? `Agent '${packageId}' is not placed in space '${spaceId}'. ` +
              `Share it into a team space (POST /api/packages/${packageId}/shares), ` +
              `have an organization owner or admin offer it (PUT /api/packages/${packageId}/access), ` +
              `or move this schedule to a space the agent is placed in.`
          : `Agent '${packageId}' is not active in space '${spaceId}'. ` +
              `Activate it via POST /api/spaces/${spaceId}/packages to resume this schedule.`,
      );
      return row;
    }

    // Same resolver as a manual run: the schedule's own `version_override`, or
    // the latest published version when it has none. No authority check — the
    // principal who created the schedule proved it then (`routes/schedules.ts`),
    // and this path has no Hono context to re-ask with. Every resolution failure
    // (missing version, unreadable archive, storage outage) produces a visible
    // failed run.
    let agent: LoadedPackage;
    let overrideVersionLabel: string | undefined;
    try {
      const resolved = await resolveAgentRunVersion(draftAgent, versionOverride);
      agent = resolved.agent;
      overrideVersionLabel = resolved.overrideVersionLabel;
      agentDenorm = extractRunAgentDenorm(agent);
    } catch (err) {
      if (err instanceof ApiError) {
        logger.warn("Schedule version resolution failed, skipping run", {
          scheduleId,
          packageId,
          code: err.code,
          detail: err.message,
        });
        await failSchedule(err.message);
        return row;
      }
      // Storage/SDK/programming error text stays in the log: the run row is user-visible.
      logger.error("Schedule version resolution threw, recording a failed run", {
        scheduleId,
        packageId,
        error: getErrorMessage(err),
      });
      await failSchedule("The scheduled version could not be loaded (internal error)");
      return row;
    }

    // The settings in force: editor defaults + locked fields for the input
    // resolution below, and the model this fire launches with.
    const packageSettings = await getPackageSettingsInForce({ orgId, spaceId }, packageId);

    // Shared preflight: validate readiness
    try {
      await resolveRunPreflight({
        agent,
        versionRef: versionRefOf(overrideVersionLabel),
        spaceId,
        orgId,
        actor,
        // Schedule freezes per-integration picks at create time; forward
        // them so readiness honours the same disambiguation the run
        // pipeline will use a few lines down (matches the "single source
        // of truth" intent of overrides).
        launchOverrides,
        // `package_schedules.dependency_overrides` — the same value forwarded
        // into `prepareAndExecuteRun` below. Without it a schedule pinned to a
        // working copy would have its readiness judged against the published
        // version it is deliberately bypassing, and `failSchedule` would stop
        // the schedule over a disagreement it invented.
        dependencyOverrides,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        // A refusal carrying a schedule-owned verdict disables the schedule, whoever wrote it
        // (a write for another member accepts an open choice the fire then refuses), and the
        // failed run names those verdicts. Any other: armed.
        const owned = err.fieldErrors?.filter(isScheduleOwned) ?? [];
        const disabled =
          owned.length > 0 && (await disableScheduleAtFire(row, "connection_choice_invalid"));
        logger.warn("Agent readiness check failed, skipping schedule", {
          scheduleId,
          packageId,
          code: err.code,
          detail: err.message,
          disabled,
        });
        await failSchedule(
          disabled ? `Schedule disabled: ${owned.map((e) => e.message).join(" ")}` : err.message,
        );
        return row;
      }
      logger.error("Unexpected error during schedule preflight", {
        scheduleId,
        packageId,
        error: getErrorMessage(err),
      });
      await failSchedule(`Preflight error: ${failureMessage(err)}`);
      return row;
    }

    // Judged again at each fire: the layers and the manifest can drift after the
    // schedule was written (a field locked since, a tightened schema, a message
    // now required). A cron fire has no caller to answer, so a refusal becomes
    // `failSchedule` + a visible failed run rather than a throw into the worker.
    let resolvedInput: Record<string, unknown>;
    try {
      const resolution = resolveScheduledRequest(agent, packageSettings, { message, input });
      if (resolution.errors) {
        logger.warn("Scheduled input validation failed, skipping run", {
          scheduleId,
          packageId,
          errors: resolution.errors,
        });
        await failSchedule(
          `Input validation failed: ${resolution.errors.map((e) => e.message).join(", ")}`,
        );
        return row;
      }
      resolvedInput = resolution.input;
    } catch (err) {
      if (err instanceof ApiError) {
        logger.warn("Scheduled request refused, skipping run", {
          scheduleId,
          packageId,
          code: err.code,
          detail: err.message,
        });
        await failSchedule(err.message);
        return row;
      }
      throw err;
    }

    const runId = prefixedId("run");

    const finalModelIds = [
      ...(row.modelIdOverride ? [row.modelIdOverride] : []),
      ...packageSettings.modelIds,
    ];

    try {
      await prepareAndExecuteRun({
        runId,
        agent,
        orgId,
        actor,
        // A schedule never spends a personal credential: organization credentials only.
        payerUserId: null,
        message: message && { text: message.text, files: [] },
        messageAuthored: message ? false : null,
        input: resolvedInput,
        modelIds: finalModelIds,
        generationConfig: packageSettings.generationConfig,
        generationConfigOverride: row.generationConfigOverride ?? null,
        runSize: packageSettings.runSize,
        overrideVersionLabel,
        scheduleId,
        spaceId,
        launchOverrides,
        dependencyOverrides,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        logger.warn("Scheduled run pipeline failed", {
          scheduleId,
          packageId,
          orgId,
          code: err.code,
          detail: err.message,
        });
        await failSchedule(err.message);
        return row;
      }
      throw err;
    }

    logger.info("Triggering scheduled run", {
      runId,
      packageId,
      scheduleId,
      orgId,
    });
  } catch (err) {
    logger.error("Failed to trigger schedule", {
      scheduleId,
      packageId,
      error: getErrorMessage(err),
    });
  }
  return row;
}

// ---------------------------------------------------------------------------
// CRUD helpers
// ---------------------------------------------------------------------------

/**
 * Schedules of `orgId` across the spaces of `grants` — one per space where the
 * caller holds `schedules:read` — oldest first. Powers `GET /api/schedules`
 * (one grant, the request's space) and `GET /api/orgs/{orgId}/schedules`, and
 * with `id` the two reads of one schedule. The run counters of each schedule
 * follow its own space's grant (`runReadCondition`): a schedule's runs live in
 * its space.
 */
export async function listSchedules(
  orgId: string,
  grants: readonly SpaceGrant[],
  viewer: Actor | null,
  { packageId, id }: { packageId?: string; id?: string } = {},
): Promise<EnrichedSchedule[]> {
  if (grants.length === 0) return [];
  const rows = await db
    .select()
    .from(schedules)
    .where(
      and(
        eq(schedules.orgId, orgId),
        inArray(
          schedules.spaceId,
          grants.map((g) => g.spaceId),
        ),
        packageId ? eq(schedules.packageId, packageId) : undefined,
        id ? eq(schedules.id, id) : undefined,
      ),
    )
    .orderBy(asc(schedules.createdAt), asc(schedules.id));
  return enrichSchedules(rows.map(toSchedule), orgId, viewer, runReadCondition(grants, viewer));
}

export async function listPackageSchedules(
  scope: SpaceScope,
  packageId: string,
  viewer: Actor | null,
  visibility: SQL | undefined,
): Promise<EnrichedSchedule[]> {
  const rows = await db
    .select()
    .from(schedules)
    .where(
      scopedWhere(schedules, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(schedules.packageId, packageId)],
      }),
    )
    .orderBy(asc(schedules.createdAt));
  return enrichSchedules(rows.map(toSchedule), scope.orgId, viewer, visibility);
}

/** The bare schedule row, before any enrichment — what a write path reads to diff against. */
export async function loadSchedule(id: string, scope: SpaceScope): Promise<ScheduleWireDto | null> {
  const rows = await db
    .select()
    .from(schedules)
    .where(
      scopedWhere(schedules, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(schedules.id, id)],
      }),
    )
    .limit(1);
  return rows[0] ? toSchedule(rows[0]) : null;
}

/** Per-schedule run counters served with the schedule itself (see {@link loadScheduleRunStats}). */
interface ScheduleRunStats {
  runningRuns: number;
  unreadCount: number;
  lastRunNumber: number;
}

const EMPTY_RUN_STATS: ScheduleRunStats = { runningRuns: 0, unreadCount: 0, lastRunNumber: 0 };

/**
 * The three run counters every schedule card shows — active runs, unread runs
 * for the VIEWER, and the highest run number — as ONE grouped query over the
 * whole list.
 *
 * These used to be derived client-side: each card fetched
 * `GET /api/schedules/:id/runs` (up to 20 enriched rows, each with its own
 * unread EXISTS and file subqueries) purely to count three things, so a
 * dashboard listing N schedules issued N extra HTTP requests and ~2N SQL
 * queries. Serving them from the list the cards already have removes the fan-out
 * entirely.
 *
 * Two deliberate semantics:
 *  - the counts span ALL of a schedule's runs, not the most recent page. The
 *    per-card version counted within the 20 rows it happened to fetch, so a
 *    schedule with 25 unread runs reported 20.
 *  - `unreadCount` is scoped to the VIEWER (`unreadRunCondition` on the polymorphic
 *    recipient tuple), never to the schedule's own actor — the same rule
 *    as run lists, so a member and an end-user never observe each other's
 *    read state. A null viewer (no actor context) reports 0.
 *
 * `visibility` is the caller's run-read predicate — `runReadCondition` over the
 * listed spaces for {@link listSchedules}, `runVisibilityFilter` for one
 * agent's schedules — so the counters span exactly the runs the caller may
 * open from the card. Without
 * it a member without `runs:read-all` would read "3 running" off a colleague's
 * schedule and find an empty run list behind it.
 */
async function loadScheduleRunStats(
  scheduleIds: string[],
  orgId: string,
  viewer: Actor | null,
  visibility: SQL | undefined,
): Promise<Map<string, ScheduleRunStats>> {
  if (scheduleIds.length === 0) return new Map();

  const rows = await db
    .select({
      scheduleId: runs.scheduleId,
      runningRuns: sql<string>`count(*) filter (where ${inArray(runs.status, [
        ...activeRunStatusValues,
      ])})`,
      unreadCount: sql<string>`count(*) filter (where ${unreadRunCondition(viewer)})`,
      lastRunNumber: sql<string>`coalesce(max(${runs.runNumber}), 0)`,
    })
    .from(runs)
    // `scheduleId` is already unique per org, but the org filter keeps the read
    // tenant-scoped by construction rather than by trusting the id list.
    .where(and(eq(runs.orgId, orgId), inArray(runs.scheduleId, scheduleIds), visibility))
    .groupBy(runs.scheduleId);

  // postgres.js returns count()/max() as numeric STRINGS — coerce here so the
  // wire DTO carries real numbers.
  return new Map(
    rows
      .filter((r): r is typeof r & { scheduleId: string } => r.scheduleId !== null)
      .map((r) => [
        r.scheduleId,
        {
          runningRuns: Number(r.runningRuns),
          unreadCount: Number(r.unreadCount),
          lastRunNumber: Number(r.lastRunNumber),
        },
      ]),
  );
}

/**
 * Enrich schedules with the display name of their agent and of the actor
 * (member or end-user) each schedule runs as, plus the viewer-scoped run counters the list UI would
 * otherwise fetch per row. Batches every lookup across the whole list.
 *
 * @param viewer Actor the response is being rendered for — scopes
 *   `unread_count` only. Null when there is no actor context.
 * @param visibility Caller's run-read predicate — scopes `running_runs` and
 *   `last_run_number` (see {@link loadScheduleRunStats}).
 */
async function enrichSchedules(
  schedules: ScheduleWireDto[],
  orgId: string,
  viewer: Actor | null,
  visibility: SQL | undefined,
): Promise<EnrichedSchedule[]> {
  if (schedules.length === 0) return [];

  const userIds = [...new Set(schedules.map((s) => s.userId).filter((id): id is string => !!id))];

  const packageIds = [...new Set(schedules.map((s) => s.packageId))];

  const [userNameMap, endUserNameMap, runStats, packageRows] = await Promise.all([
    batchLoadUserNames(userIds),
    batchLoadScheduleEndUserNames(orgId, schedules),
    loadScheduleRunStats(
      schedules.map((s) => s.id),
      orgId,
      viewer,
      visibility,
    ),
    // The agent's name rides on the schedule so a list spanning spaces names an
    // agent the caller's working space does not place — the client has no
    // other way to resolve it. The package is there: a schedule cascades with it.
    db
      .select({ id: packages.id, draftManifest: packages.draftManifest })
      .from(packages)
      .where(and(inArray(packages.id, packageIds), orgOrSystemFilter(orgId))),
  ]);
  const agentNameMap = new Map(packageRows.map((r) => [r.id, getPackageDisplayName(r)]));

  return schedules.map((schedule) => {
    let actorName: string | null = null;
    let actorType: "user" | "end_user" | null = null;
    if (schedule.userId) {
      actorType = "user";
      actorName = userNameMap.get(schedule.userId) ?? null;
    } else if (schedule.endUserId) {
      actorType = "end_user";
      actorName = endUserNameMap.get(schedule.id) ?? null;
    }
    // A schedule that never fired has no `runs` rows, hence no group — zeroes.
    const stats = runStats.get(schedule.id) ?? EMPTY_RUN_STATS;
    return {
      ...schedule,
      agent_name: agentNameMap.get(schedule.packageId) ?? schedule.packageId,
      actor_name: actorName,
      actor_type: actorType,
      running_runs: stats.runningRuns,
      unread_count: stats.unreadCount,
      last_run_number: stats.lastRunNumber,
    };
  });
}

async function enrichSchedule(
  schedule: ScheduleWireDto,
  viewer: Actor | null,
  visibility: SQL | undefined,
): Promise<EnrichedSchedule> {
  const [enriched] = await enrichSchedules([schedule], schedule.orgId, viewer, visibility);
  // enrichSchedules maps each input row, including a schedule without runs.
  return enriched!;
}

type ScheduleRow = typeof schedules.$inferSelect;

export interface NewSchedule {
  name?: string;
  cronExpression: string;
  timezone?: string;
  message?: ScheduleWireDto["message"];
  input?: Record<string, unknown>;
  modelIdOverride?: string | null;
  generationConfigOverride?: ModelGenerationSettings | null;
  versionOverride?: string | null;
  connectionOverrides?: ConnectionOverrides | null;
  dependencyOverrides?: Record<string, string> | null;
  /** The governance the write was judged under: a created schedule is armed, so required. */
  judgedGovernance?: ScheduleGovernance;
}

/** The queue follows a committed row: armed while it is enabled, gone otherwise. */
export async function syncScheduleJob(row: ScheduleRow): Promise<void> {
  if (row.enabled) await upsertScheduleJob(row);
  else await removeScheduleJob(row.id);
}

export async function createSchedule(
  writer: AgentWriter,
  scope: SpaceScope,
  packageId: string,
  actor: Actor,
  data: NewSchedule,
): Promise<EnrichedSchedule> {
  const row = await db.transaction((tx) =>
    insertSchedule(tx, writer, scope, packageId, actor, data),
  );
  await syncScheduleJob(row);

  // Same EnrichedSchedule serializer as listSchedules, so the
  // create response matches the GET detail shape (actor_name/actor_type).
  // Neither a viewer nor a visibility predicate is needed here: the schedule
  // was just created, so it has no runs and every counter is zero for anyone.
  return enrichSchedule(toSchedule(row), null, undefined);
}

/** {@link createSchedule}'s write on `tx`: the caller arms the row once committed ({@link syncScheduleJob}). */
export async function insertSchedule(
  tx: Tx,
  writer: AgentWriter,
  scope: SpaceScope,
  packageId: string,
  actor: Actor,
  data: NewSchedule,
): Promise<ScheduleRow> {
  await assertAssistantWrite(writer, packageId, tx);
  await assertAssistantActor(packageId, actor, tx);
  const id = prefixedId("sched");
  const tz = data.timezone || "UTC";

  // Compute next run (cron parsing only)
  const nextRun = computeNextRun(data.cronExpression, tz);

  await assertScheduleAgentActive(tx, scope, packageId);
  await assertScheduleGovernanceUnchanged(
    tx,
    scope.spaceId,
    packageId,
    actor,
    data.judgedGovernance,
    data.connectionOverrides ?? null,
  );
  const [row] = await tx
    .insert(schedules)
    .values({
      id,
      packageId,
      userId: actor.type === "user" ? actor.id : null,
      endUserId: actor.type === "end_user" ? actor.id : null,
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      name: data.name ?? null,
      enabled: true,
      cronExpression: data.cronExpression,
      timezone: tz,
      message: data.message ?? null,
      input: data.input ?? null,
      modelIdOverride: data.modelIdOverride ?? null,
      generationConfigOverride: data.generationConfigOverride ?? null,
      versionOverride: data.versionOverride ?? null,
      connectionOverrides: data.connectionOverrides ?? null,
      dependencyOverrides: data.dependencyOverrides ?? null,
      nextRunAt: nextRun ?? null,
    })
    .returning();
  if (!row) {
    throw internalError();
  }
  return row;
}

/** The caller's read of the row a write is judged against: the `updatedAt` token + fallbacks. */
export type ScheduleWriteSnapshot = Pick<
  ScheduleWireDto,
  | "id"
  | "packageId"
  | "userId"
  | "endUserId"
  | "updatedAt"
  | "enabled"
  | "cron_expression"
  | "timezone"
  | "connection_overrides"
>;

export interface SchedulePatch {
  name?: string;
  cronExpression?: string;
  timezone?: string;
  message?: ScheduleWireDto["message"];
  input?: Record<string, unknown>;
  enabled?: boolean;
  modelIdOverride?: string | null;
  generationConfigOverride?: ModelGenerationSettings | null;
  versionOverride?: string | null;
  connectionOverrides?: ConnectionOverrides | null;
  dependencyOverrides?: Record<string, string> | null;
  /** The governance the write was judged under: required when it leaves the schedule armed. */
  judgedGovernance?: ScheduleGovernance;
  // Re-point the schedule's execution identity. When set, overwrites
  // both `userId` and `endUserId` (one non-null, mirroring create). Never
  // clears the actor — the non-null type preserves the invariant that a
  // schedule always has an execution identity.
  actor?: Actor;
}

export async function updateSchedule(
  writer: AgentWriter,
  scope: SpaceScope,
  expected: ScheduleWriteSnapshot,
  data: SchedulePatch,
  /** Actor the response is rendered for — scopes `unread_count` only. */
  viewer: Actor | null,
  /** Caller's run-read predicate — scopes the run counters of the echoed row. */
  visibility: SQL | undefined,
): Promise<EnrichedSchedule> {
  const row = await writeSchedulePatch(db, writer, scope, expected, data);
  await syncScheduleJob(row);

  // Same EnrichedSchedule serializer as listSchedules, so the
  // update response matches the GET detail shape (actor/run counters).
  return enrichSchedule(toSchedule(row), viewer, visibility);
}

/**
 * Merge-update a schedule as a compare-and-set on `expected.updatedAt` (409 otherwise) — not a
 * held lock, which PGlite's single connection would deadlock the caller's `db` checks on. A patch
 * leaving the schedule armed also re-checks, in the same transaction, the governance it was judged
 * under (409 `schedule_governance_changed`, `assertScheduleGovernanceUnchanged`); one leaving it
 * disabled needs none: it fires nothing, and arming it later is judged then. The caller moves the
 * job once committed ({@link syncScheduleJob}).
 */
export async function writeSchedulePatch(
  executor: DbOrTx,
  writer: AgentWriter,
  scope: SpaceScope,
  expected: ScheduleWriteSnapshot,
  data: SchedulePatch,
): Promise<ScheduleRow> {
  await assertAssistantWrite(writer, expected.packageId, executor);
  if (data.actor) await assertAssistantActor(expected.packageId, data.actor, executor);
  const cronExpr = data.cronExpression ?? expected.cron_expression;
  const tz = data.timezone ?? expected.timezone;
  const enabled = data.enabled ?? expected.enabled;

  // Compute next run (cron parsing only)
  const nextRun = enabled ? computeNextRun(cronExpr, tz) : null;

  const payload: Record<string, unknown> = {
    cronExpression: cronExpr,
    timezone: tz,
    enabled,
    nextRunAt: nextRun ?? null,
    updatedAt: nextScheduleVersion,
  };
  if (enabled) payload.disabledReason = null;
  if (data.name !== undefined) payload.name = data.name;
  if (data.input !== undefined) payload.input = data.input;
  // Explicit `null` clears the value; `undefined` leaves it untouched.
  if (data.message !== undefined) payload.message = data.message;
  if (data.modelIdOverride !== undefined) payload.modelIdOverride = data.modelIdOverride;
  if (data.generationConfigOverride !== undefined)
    payload.generationConfigOverride = data.generationConfigOverride;
  if (data.versionOverride !== undefined) payload.versionOverride = data.versionOverride;
  if (data.connectionOverrides !== undefined)
    payload.connectionOverrides = data.connectionOverrides;
  if (data.dependencyOverrides !== undefined)
    payload.dependencyOverrides = data.dependencyOverrides;
  if (data.actor) {
    payload.userId = data.actor.type === "user" ? data.actor.id : null;
    payload.endUserId = data.actor.type === "end_user" ? data.actor.id : null;
  }

  const update = (handle: DbOrTx) =>
    handle
      .update(schedules)
      .set(payload)
      .where(
        scopedWhere(schedules, {
          orgId: scope.orgId,
          spaceId: scope.spaceId,
          extra: [eq(schedules.id, expected.id), unchangedSince(expected.updatedAt)],
        }),
      )
      .returning();
  const [row] = !enabled
    ? await update(executor)
    : await inTransaction(executor, async (tx) => {
        if (!expected.enabled) await assertScheduleAgentActive(tx, scope, expected.packageId);
        await assertScheduleGovernanceUnchanged(
          tx,
          scope.spaceId,
          expected.packageId,
          data.actor ?? actorFromIds(expected.userId, expected.endUserId)!,
          data.judgedGovernance,
          data.connectionOverrides !== undefined
            ? data.connectionOverrides
            : expected.connection_overrides,
        );
        return update(tx);
      });

  // Changed or deleted since the caller read it: every check it ran judged another row.
  if (!row) {
    throw conflict(
      "schedule_modified_concurrently",
      "The schedule changed while this request was being handled. Reload it and retry.",
    );
  }
  return row;
}

/**
 * Drop the locked input fields from every schedule of one agent in one space when its lock set is
 * written, else each tick fails `locked_input_field` ({@link withoutLockedFields}: the field
 * re-resolves from the editor value). Bumps `updated_at`, so a concurrent schedule write gets a 409.
 */
export async function dropLockedFieldsFromSchedules(
  tx: Tx,
  scope: SpaceScope,
  packageId: string,
  lockedFields: readonly string[],
): Promise<void> {
  if (lockedFields.length === 0) return;

  const rows = await tx
    .select({ id: schedules.id, input: schedules.input })
    .from(schedules)
    .where(
      scopedWhere(schedules, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(schedules.packageId, packageId)],
      }),
    )
    // Id order, like every writer locking several schedules (`schedules-naming-connection.ts`).
    .orderBy(asc(schedules.id))
    .for("update");

  for (const row of rows) {
    const input = asRecordOrNull(row.input);
    if (!input) continue;
    const stripped = withoutLockedFields(input, lockedFields);
    // Only touch a schedule that actually answers a locked field — every other
    // schedule keeps its row, its `updatedAt` and its queue job untouched.
    if (Object.keys(stripped).length === Object.keys(input).length) continue;
    await tx
      .update(schedules)
      .set({ input: stripped, updatedAt: nextScheduleVersion })
      .where(eq(schedules.id, row.id));
  }
}

export async function deleteSchedule(
  writer: AgentWriter,
  scope: SpaceScope,
  id: string,
): Promise<boolean> {
  const deleted = await deleteScheduleRow(db, writer, scope, id);
  await removeScheduleJobs([id]);
  return deleted;
}

/**
 * {@link deleteSchedule}'s write on `executor`: the caller removes the job once committed. A tick
 * landing in between finds no row and launches nothing.
 */
export async function deleteScheduleRow(
  executor: DbOrTx,
  writer: AgentWriter,
  scope: SpaceScope,
  id: string,
): Promise<boolean> {
  const schedule = scopedWhere(schedules, {
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    extra: [eq(schedules.id, id)],
  });
  const [row] = await executor
    .select({ packageId: schedules.packageId })
    .from(schedules)
    .where(schedule)
    .limit(1);
  if (!row) return false;
  await assertAssistantWrite(writer, row.packageId, executor);
  const deleted = await executor.delete(schedules).where(schedule).returning({ id: schedules.id });
  return deleted.length > 0;
}
