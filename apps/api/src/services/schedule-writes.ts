// SPDX-License-Identifier: Apache-2.0

/** What a schedule may be: the judgement of every write of one, whichever door it comes through. */

import type { Context } from "hono";
import { z } from "zod";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { isBlankMessage } from "@appstrate/core/agent-message";
import { asJSONSchemaObject, schemaHasFileFields } from "@appstrate/core/form";
import {
  modelGenerationSettingsSchema,
  reconcileModelGenerationSettings,
} from "@appstrate/core/model-generation";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import type { AppEnv, LoadedPackage } from "../types/index.ts";
import { getActor, actorFromIds, type Actor } from "../lib/actor.ts";
import { computeNextRun, isValidCron } from "../lib/cron.ts";
import {
  ApiError,
  invalidRequest,
  notFound,
  validationFailed,
  type ResolutionFieldError,
} from "../lib/errors.ts";
import {
  assertConnectionOverridesAllowed,
  assertDependencyOverrideKeysDeclared,
  connectionOverridesSchema,
  dependencyOverridesSchema,
} from "../lib/launch-schemas.ts";
import {
  assertDraftSelectorAllowed,
  assertDependencyDraftOverridesAllowed,
} from "../lib/package-access.ts";
import { inputValuesSchema } from "../lib/jsonb-schemas.ts";
import { hasFullAccess } from "../lib/permissions.ts";
import { isUserPrincipal } from "../lib/principal.ts";
import { getSpaceScope, type SpaceScope } from "../lib/scope.ts";
import { callerOrgRole } from "../lib/view-as.ts";
import { resolveAgentRunVersion } from "./agent-version-resolver.ts";
import { assertAssistantActor } from "./assistant/launch.ts";
import { auditDiff, type ContextAuditInput } from "./audit.ts";
import { getEndUser } from "./end-users.ts";
import {
  assertExplicitModelExists,
  requireBoundModel,
  resolveModelCascade,
  validateGenerationOverride,
} from "./org-models.ts";
import { getOrgMember } from "./organizations.ts";
import { getPackage } from "./package-catalog.ts";
import { getPackageSettingsInForce, type PackageSettingsInForce } from "./package-settings.ts";
import { inputFieldErrors } from "./request-resolution.ts";
import {
  assertScheduleConnectionsChosen,
  withScheduleFallback,
  assertScheduleOverridesReachable,
  readScheduleGovernance,
  sameRecord,
  sameSet,
} from "./schedule-connections.ts";
import {
  assertScheduleActorValid,
  resolveScheduledRequest,
  type NewSchedule,
  type SchedulePatch,
} from "./scheduler.ts";

/**
 * Refuses a cron/timezone pair no fire can come of. An unknown zone is silent all the way down:
 * `computeNextRun` answers `null` and BullMQ registers no repeat job. So the judge is
 * `computeNextRun` itself, which fills `next_run_at`, not a list of zones that could disagree with
 * the parser. The cron is checked apart, so that a bad expression blames `cron_expression`.
 */
export function assertFirable(cronExpression: string, timezone: string): void {
  if (!isValidCron(cronExpression)) {
    throw new ApiError({
      status: 400,
      code: "invalid_cron_expression",
      title: "Invalid Request",
      detail: "Invalid cron expression",
      param: "cron_expression",
    });
  }
  if (computeNextRun(cronExpression, timezone) === null) {
    throw new ApiError({
      status: 400,
      code: "invalid_timezone",
      title: "Invalid Request",
      detail: `Invalid timezone '${timezone}'`,
      param: "timezone",
    });
  }
}

/**
 * Whether this patch moves the draft selector. A value merely echoed is not an act: a form posts
 * every field back, and its author may not write the agent whose draft was chosen before them.
 */
function draftSelectorMoved(patched: string | null | undefined, stored: string | null): boolean {
  if (patched === undefined) return false;
  return (patched ?? undefined) !== (stored ?? undefined);
}

/**
 * The entries of `dependency_overrides` this patch moves: authority over a draft is judged key by
 * key, and a dropped key needs none. Whether each key names a declared dependency is judged over
 * the whole map instead, which `version_override` can invalidate alone.
 */
function movedDependencyOverrides(
  patched: Readonly<Record<string, string>> | null | undefined,
  stored: Readonly<Record<string, string>> | null,
): Record<string, string> | null {
  if (!patched) return null;
  const moved: Record<string, string> = {};
  for (const [dependencyId, selector] of Object.entries(patched)) {
    if (stored?.[dependencyId] !== selector) moved[dependencyId] = selector;
  }
  return moved;
}

/** A schedule sends no file. Only its writer is told so: a run does without an optional one. */
function assertNoFileField({ manifest }: LoadedPackage): void {
  const inputSchema = manifest.input?.schema;
  if (schemaHasFileFields(inputSchema ? asJSONSchemaObject(inputSchema) : undefined)) {
    throw invalidRequest("Cannot schedule agents with file inputs");
  }
}

/**
 * Validates a schedule's stored message and input against the manifest its fires replay, never the
 * editor's working copy: a disagreement accepted here fails at every tick. Who may choose the draft
 * is judged by the caller, at the write: a fire has no request to judge it from.
 */
function assertScheduleTargetValid(args: {
  /** The agent at the version every fire replays ({@link scheduledDefinition}). */
  definition: LoadedPackage;
  packageSettings: PackageSettingsInForce;
  message: ScheduleWireDto["message"];
  input: Record<string, unknown> | null;
}): void {
  // The editor's stored values sit under the schedule's own, so a required field they answer is not
  // demanded again; a schedule value naming a locked field is refused (400 `locked_input_field`).
  const { errors } = resolveScheduledRequest(args.definition, args.packageSettings, args);
  if (errors) throw validationFailed(inputFieldErrors(errors));
}

/** The agent definition a schedule on `packageId` fires: `versionOverride` resolved as each tick does. */
async function scheduledDefinition(
  packageId: string,
  orgId: string,
  versionOverride: string | undefined,
): Promise<LoadedPackage> {
  const agent = await getPackage(packageId, orgId);
  // Unreachable (`package_schedules.package_id` cascades); typed rather than assumed.
  if (!agent) throw notFound(`Agent '${packageId}' not found`);
  return (await resolveAgentRunVersion(agent, versionOverride)).agent;
}

// The identity a schedule runs as: exactly one of the two ids. Omitted at create, the caller; at
// update, unchanged. `strictObject` before `.refine()`, which returns a pipe `.strict()` does not
// chain on: a mistyped key would be stripped, and the schedule frozen onto the wrong identity.
const actorSchema = z
  .strictObject({
    userId: z.string().min(1).optional(),
    endUserId: z.string().min(1).optional(),
  })
  .refine((a) => (a.userId ? 1 : 0) + (a.endUserId ? 1 : 0) === 1, {
    message: "provide exactly one of userId or endUserId",
  });

/**
 * A schedule fires with its actor's reach, so naming another identity as actor and writing such a
 * schedule is an act of authority over that identity. `actor` is `null` when the write names none.
 *
 * - Another MEMBER: an org owner/admin on their own credential, and no delegate (API key,
 *   third-party OAuth client).
 * - An END USER: whoever may already borrow one. That is an API key, which does with
 *   `Appstrate-User`, and a caller holding `api-keys:create` here, who could mint that key: the
 *   same answer on both doors for the same person.
 */
export function mayGovernScheduleActor(c: Context<AppEnv>, actor: Actor | null): boolean {
  if (!actor) return true;
  const caller = getActor(c);
  if (caller.type === actor.type && caller.id === actor.id) return true;
  if (actor.type === "end_user") {
    return (
      c.get("authMethod") === "api_key" || (c.get("permissions")?.has("api-keys:create") ?? false)
    );
  }
  return isUserPrincipal(c) && hasFullAccess(callerOrgRole(c));
}

/** The refusal worded for the actor it is about. */
function governRefusal(actor: Actor, act: "name" | "write"): string {
  if (actor.type === "end_user") {
    return act === "name"
      ? "Making an end user a schedule's actor takes an API key, or the `api-keys:create` permission in this space."
      : "Changing a schedule that runs as an end user takes an API key, or the `api-keys:create` permission in this space.";
  }
  return act === "name"
    ? "Only an organization owner or admin, on their own credential, can make another member a schedule's actor."
    : "Only an organization owner or admin, on their own credential, can change a schedule that runs as another member.";
}

/** 403 unless {@link mayGovernScheduleActor}; `param` set when the write NAMES the actor. */
export function assertMayGovern(
  c: Context<AppEnv>,
  actor: Actor | null,
  act: "name" | "write",
): void {
  if (!actor || mayGovernScheduleActor(c, actor)) return;
  throw new ApiError({
    status: 403,
    code: "forbidden",
    title: "Forbidden",
    detail: governRefusal(actor, act),
    ...(act === "name" ? { param: "actor" } : {}),
  });
}

/** The actor a write body names, unresolved: `null` when it names none. */
export function selectedActor(
  selected: { userId?: string; endUserId?: string } | undefined,
): Actor | null {
  return actorFromIds(selected?.userId ?? null, selected?.endUserId ?? null);
}

/** The selected actor, within the caller's tenant: a member of the organization, an end user of the space. */
async function resolveScheduleActor(
  scope: SpaceScope,
  selected: z.output<typeof actorSchema>,
): Promise<Actor> {
  if (selected.userId) {
    const member = await getOrgMember(scope.orgId, selected.userId);
    if (!member) {
      throw invalidRequest("actor.userId is not a member of this organization", "actor.userId");
    }
    return { type: "user", id: selected.userId };
  }
  // Its 404 becomes a 400: both ids are an invalid selection.
  try {
    await getEndUser(scope, selected.endUserId!);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw invalidRequest("actor.endUserId is not an end-user of this space", "actor.endUserId");
    }
    throw err;
  }
  return { type: "end_user", id: selected.endUserId! };
}

const messageSchema = z
  .strictObject({
    text: z.string().overwrite(toPgSafe),
    files: z.never("A schedule sends no file: its message is a `text` alone.").optional(),
  })
  .transform(({ text }) => (isBlankMessage({ text }) ? null : { text }))
  .nullable();

/** `.strict()`: a field stripped in silence would be a wrong run at every fire. */
export const createScheduleSchema = z
  .object({
    name: z.string().overwrite(toPgSafe).optional(),
    cron_expression: z.string().min(1, "cron_expression is required"),
    timezone: z.string().default("UTC"),
    message: messageSchema.optional(),
    input: inputValuesSchema.default({}),
    model_id_override: z.string().optional(),
    generation_config_override: modelGenerationSettingsSchema.optional(),
    version_override: z.string().optional(),
    connection_overrides: connectionOverridesSchema.optional(),
    dependency_overrides: dependencyOverridesSchema.optional(),
    actor: actorSchema.optional(),
  })
  .strict();

/** `.strict()` for the same reason as {@link createScheduleSchema}. */
export const updateScheduleSchema = z
  .object({
    name: z.string().overwrite(toPgSafe).optional(),
    cron_expression: z.string().optional(),
    timezone: z.string().optional(),
    input: inputValuesSchema.optional(),
    enabled: z.boolean().optional(),
    // `null` clears the value; omitted leaves it untouched.
    message: messageSchema.optional(),
    model_id_override: z.string().nullable().optional(),
    generation_config_override: modelGenerationSettingsSchema.nullable().optional(),
    version_override: z.string().nullable().optional(),
    connection_overrides: connectionOverridesSchema.nullable().optional(),
    dependency_overrides: dependencyOverridesSchema.nullable().optional(),
    // No `.nullable()` — the actor can be re-pointed but never cleared.
    actor: actorSchema.optional(),
  })
  .strict();

/**
 * A schedule's version for `ETag` / `If-Match`: its `updated_at`, which every write of its
 * governed state bumps (a fire's bookkeeping does not), in milliseconds — the precision the
 * write's compare-and-set compares at.
 */
export function scheduleVersion(schedule: { updatedAt: string }): number {
  return Date.parse(schedule.updatedAt);
}

/** What a schedule will fire when its agent changes with it: not stored yet, so handed in. */
export interface FiringAgent {
  agent: LoadedPackage;
  packageSettings: PackageSettingsInForce;
  /** The integrations switched on in its space with it. */
  activating: ReadonlySet<string>;
}

/**
 * A schedule of `agent` as the caller asks for it, judged whole: what it runs, the model it
 * spends, the person it acts as and the connections it uses. It writes nothing: `write` goes to
 * `insertSchedule`, which checks again what can move meanwhile. `firing`: what the agent will have
 * ({@link FiringAgent}).
 */
export async function prepareScheduleCreate(
  c: Context<AppEnv>,
  agent: LoadedPackage,
  data: z.output<typeof createScheduleSchema>,
  firing?: Omit<FiringAgent, "agent">,
): Promise<{ actor: Actor; write: NewSchedule; warnings: ResolutionFieldError[] | null }> {
  const scope = getSpaceScope(c);
  // Request-local refusals first — no lookup needed to answer them.
  assertFirable(data.cron_expression, data.timezone);

  // Who it acts for, then what it asks. Before resolving the actor, so a refused caller cannot
  // probe who is a member.
  assertMayGovern(c, selectedActor(data.actor), "name");
  const actor = data.actor ? await resolveScheduleActor(scope, data.actor) : getActor(c);
  await assertScheduleActorValid(actor, scope.orgId, scope.spaceId);

  const packageSettings =
    firing?.packageSettings ?? (await getPackageSettingsInForce(scope, agent.id));
  // A creation chooses every selector it carries, so each is judged.
  await assertDraftSelectorAllowed(c, agent.id, data.version_override);
  const effectiveAgent = (await resolveAgentRunVersion(agent, data.version_override)).agent;
  assertNoFileField(effectiveAgent);
  assertScheduleTargetValid({
    definition: effectiveAgent,
    packageSettings,
    message: data.message ?? null,
    input: data.input,
  });
  // Refused here, not at every tick: a key the effective manifest does not declare.
  assertConnectionOverridesAllowed(
    effectiveAgent.manifest as unknown as Record<string, unknown>,
    data.connection_overrides,
  );
  await assertDependencyDraftOverridesAllowed(
    c,
    data.dependency_overrides,
    effectiveAgent.manifest as unknown as Record<string, unknown>,
  );

  // For its 404: the cascade below falls through silently on an unknown id.
  await assertExplicitModelExists(scope.orgId, data.model_id_override);
  // A schedule has no payer: its EFFECTIVE model (override, else the agent's model here,
  // else the org default) must be bound to an organization credential.
  const scheduled = await resolveModelCascade(
    scope.orgId,
    agent.id,
    [...(data.model_id_override ? [data.model_id_override] : []), ...packageSettings.modelIds],
    null,
  );
  if (scheduled) requireBoundModel(scheduled.model, null);
  let generationConfigOverride = data.generation_config_override;
  if (generationConfigOverride && Object.keys(generationConfigOverride).length > 0) {
    generationConfigOverride = validateGenerationOverride(
      generationConfigOverride,
      scheduled?.model ?? null,
      "generation_config_override",
    );
  }

  // Armed: its connection choice is made now — under the governance read here, which the insert
  // re-checks.
  const judgedGovernance = await readScheduleGovernance(
    scope.spaceId,
    agent.id,
    actor.type === "user" ? actor.id : null,
  );
  await assertScheduleOverridesReachable({
    spaceId: scope.spaceId,
    actor,
    caller: getActor(c),
    connectionOverrides: data.connection_overrides ?? null,
    storedOverrides: null,
  });
  const connectionOverrides = await withScheduleFallback({
    agent: effectiveAgent,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    actor,
    caller: getActor(c),
    connectionOverrides: data.connection_overrides ?? null,
    dependencyOverrides: data.dependency_overrides ?? null,
    activating: firing?.activating,
  });
  const warnings = await assertScheduleConnectionsChosen({
    agent: effectiveAgent,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    actor,
    caller: getActor(c),
    connectionOverrides,
    dependencyOverrides: data.dependency_overrides ?? null,
    activating: firing?.activating,
  });

  return {
    actor,
    warnings,
    write: {
      name: data.name,
      cronExpression: data.cron_expression,
      timezone: data.timezone,
      message: data.message,
      input: data.input,
      modelIdOverride: data.model_id_override ?? null,
      generationConfigOverride: generationConfigOverride ?? null,
      versionOverride: data.version_override ?? null,
      connectionOverrides,
      dependencyOverrides: data.dependency_overrides ?? null,
      judgedGovernance,
    },
  };
}

export function scheduleCreatedAudit(
  packageId: string,
  actor: Actor,
  schedule: ScheduleWireDto,
): ContextAuditInput {
  return {
    action: "schedule.created",
    resourceType: "schedule",
    resourceId: schedule.id,
    after: {
      packageId,
      name: schedule.name,
      cronExpression: schedule.cron_expression,
      timezone: schedule.timezone,
      message: schedule.message,
      input: schedule.input,
      modelIdOverride: schedule.model_id_override,
      generationConfigOverride: schedule.generation_config_override,
      versionOverride: schedule.version_override,
      connectionOverrides: schedule.connection_overrides,
      dependencyOverrides: schedule.dependency_overrides,
      actorType: actor.type,
      actorId: actor.id,
    },
  };
}

/** {@link prepareScheduleCreate} of a patch of `existing`, for `writeSchedulePatch`. */
export async function prepareScheduleUpdate(
  c: Context<AppEnv>,
  existing: ScheduleWireDto,
  data: z.output<typeof updateScheduleSchema>,
  firing?: FiringAgent,
): Promise<{
  write: SchedulePatch;
  warnings: ResolutionFieldError[] | null;
  audit: ContextAuditInput | null;
}> {
  const scope = getSpaceScope(c);
  // Only when the patch touches either half, over the effective pair: an unrelated patch must stay
  // applicable whatever the row holds.
  if (data.cron_expression !== undefined || data.timezone !== undefined) {
    assertFirable(
      data.cron_expression ?? existing.cron_expression,
      data.timezone ?? existing.timezone,
    );
  }

  // Who it acts for, then what it asks.
  assertMayGovern(c, selectedActor(data.actor), "name");
  const actor = data.actor ? await resolveScheduleActor(scope, data.actor) : undefined;
  // `package_schedules_exactly_one_actor` guarantees exactly one of the two ids.
  const existingActor = actorFromIds(existing.userId, existing.endUserId)!;
  const actorChanged =
    !!actor && (actor.type !== existingActor.type || actor.id !== existingActor.id);
  const nextActor = actor ?? existingActor;
  const armed = data.enabled ?? existing.enabled;
  if (armed) await assertScheduleActorValid(nextActor, scope.orgId, scope.spaceId);
  if (actor) await assertAssistantActor(existing.packageId, actor);

  const packageSettings =
    firing?.packageSettings ?? (await getPackageSettingsInForce(scope, existing.packageId));

  // The selector the row replays after the patch: every judgement below is made against it.
  const nextVersionOverride =
    (data.version_override !== undefined ? data.version_override : existing.version_override) ??
    undefined;
  let fired: Promise<LoadedPackage> | undefined;
  /** The definition this row fires after the patch, resolved once, when a gate first needs it. */
  const firedDefinition = () =>
    firing
      ? Promise.resolve(firing.agent)
      : (fired ??= scheduledDefinition(existing.packageId, scope.orgId, nextVersionOverride));

  if (draftSelectorMoved(data.version_override, existing.version_override)) {
    await assertDraftSelectorAllowed(c, existing.packageId, data.version_override);
  }

  // Only when the patch moves the message, the input or the manifest, judged together, or turns the
  // row back on: a patch that reduces what the row does (`enabled: false`) must apply even to an
  // agent whose version no longer resolves.
  const rewritten =
    data.message !== undefined || data.input !== undefined || data.version_override !== undefined;
  const turnedOn = data.enabled === true && !existing.enabled;
  if (rewritten) assertNoFileField(await firedDefinition());
  if (rewritten || turnedOn) {
    assertScheduleTargetValid({
      definition: await firedDefinition(),
      packageSettings,
      message: data.message === undefined ? existing.message : data.message,
      input: data.input ?? existing.input,
    });
  }

  // Judged in two halves. Form: whether each key names a declared dependency, over the whole map the
  // row will replay, whenever the map or the manifest moves. Authority: over the moved entries alone.
  const effectiveDependencyOverrides =
    data.dependency_overrides !== undefined
      ? data.dependency_overrides
      : existing.dependency_overrides;
  const movedDeps = movedDependencyOverrides(
    data.dependency_overrides,
    existing.dependency_overrides,
  );
  if (
    (data.version_override !== undefined || data.dependency_overrides !== undefined) &&
    effectiveDependencyOverrides &&
    Object.keys(effectiveDependencyOverrides).length > 0
  ) {
    const targetManifest = (await firedDefinition()).manifest as unknown as Record<string, unknown>;
    assertDependencyOverrideKeysDeclared(targetManifest, effectiveDependencyOverrides);
    if (movedDeps && Object.keys(movedDeps).length > 0) {
      await assertDependencyDraftOverridesAllowed(c, movedDeps, targetManifest);
    }
  }

  // For its 404: the cascade below falls through silently on an unknown id.
  await assertExplicitModelExists(scope.orgId, data.model_id_override);
  let generationConfigOverride = data.generation_config_override;
  const reconcilesGeneration =
    (generationConfigOverride && Object.keys(generationConfigOverride).length > 0) ||
    (generationConfigOverride === undefined &&
      data.model_id_override !== undefined &&
      !!existing.generation_config_override);
  // Judged when the patch moves the model or arms the row; a patch that only reduces
  // what the row does stays applicable.
  const judgesModel = data.model_id_override !== undefined || data.enabled === true;
  const effectiveModelOverride =
    data.model_id_override !== undefined ? data.model_id_override : existing.model_id_override;
  const scheduled =
    judgesModel || reconcilesGeneration
      ? await resolveModelCascade(
          scope.orgId,
          existing.packageId,
          [
            ...(effectiveModelOverride ? [effectiveModelOverride] : []),
            ...packageSettings.modelIds,
          ],
          null,
        )
      : null;
  if (judgesModel && scheduled) requireBoundModel(scheduled.model, null);
  if (reconcilesGeneration) {
    const selectedModel = scheduled?.model ?? null;

    if (generationConfigOverride && Object.keys(generationConfigOverride).length > 0) {
      generationConfigOverride = validateGenerationOverride(
        generationConfigOverride,
        selectedModel,
        "generation_config_override",
      );
    } else if (existing.generation_config_override) {
      generationConfigOverride = reconcileModelGenerationSettings(
        existing.generation_config_override,
        selectedModel?.generation,
      );
    }
  }

  // The stored picks are the previous identity's connections: dropped unless the patch brings its own.
  let connectionOverrides =
    actorChanged && data.connection_overrides === undefined ? null : data.connection_overrides;

  let nextOverrides =
    connectionOverrides !== undefined ? connectionOverrides : existing.connection_overrides;
  // Form, on the same trigger as the dependency map above.
  if (
    (data.version_override !== undefined || data.connection_overrides !== undefined) &&
    nextOverrides &&
    Object.keys(nextOverrides).length > 0
  ) {
    assertConnectionOverridesAllowed(
      (await firedDefinition()).manifest as unknown as Record<string, unknown>,
      nextOverrides,
    );
  }
  // Read before any judgment of the set: the update re-checks it when it leaves the row armed.
  const judgedGovernance = await readScheduleGovernance(
    scope.spaceId,
    existing.packageId,
    nextActor.type === "user" ? nextActor.id : null,
  );
  // On EVERY write: a disabled row must not store a pick that arming it later would trust.
  await assertScheduleOverridesReachable({
    spaceId: scope.spaceId,
    actor: nextActor,
    caller: getActor(c),
    connectionOverrides: nextOverrides,
    storedOverrides: actorChanged ? null : existing.connection_overrides,
  });
  // Armed: re-judged on every write, since a connection made after the last can open the choice.
  // `warnings` stays `null` unless this write moves what a fire resolves with: a disabled
  // schedule fires nothing, and an unrelated edit has no news to report.
  const resolutionMoved =
    actorChanged ||
    turnedOn ||
    draftSelectorMoved(data.version_override, existing.version_override) ||
    !sameRecord(nextOverrides, existing.connection_overrides, sameSet) ||
    !sameRecord(effectiveDependencyOverrides, existing.dependency_overrides, (x, y) => x === y);
  let warnings: ResolutionFieldError[] | null = null;
  if (armed) {
    // A version that cannot resolve already fails every tick; it must not block a rename.
    const definition = await firedDefinition().catch((err: unknown) => {
      if (err instanceof ApiError) return null;
      throw err;
    });
    if (definition) {
      // The fallback named here, not by the client: a write that adds nothing stores
      // what it was sent, so a patch of another field leaves the set as it is.
      const named = await withScheduleFallback({
        agent: definition,
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        actor: nextActor,
        caller: getActor(c),
        connectionOverrides: nextOverrides,
        dependencyOverrides: effectiveDependencyOverrides ?? null,
        activating: firing?.activating,
      });
      if (named !== nextOverrides) connectionOverrides = nextOverrides = named;
      const judged = await assertScheduleConnectionsChosen({
        agent: definition,
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        actor: nextActor,
        caller: getActor(c),
        connectionOverrides: nextOverrides,
        dependencyOverrides: effectiveDependencyOverrides ?? null,
        activating: firing?.activating,
      });
      if (resolutionMoved) warnings = judged;
    }
  }

  // `connectionOverrides` is recorded when an actor change reset it without the patch naming it.
  const diff = auditDiff({
    name: [existing.name, data.name],
    cronExpression: [existing.cron_expression, data.cron_expression],
    timezone: [existing.timezone, data.timezone],
    message: [existing.message, data.message],
    input: [existing.input, data.input],
    enabled: [existing.enabled, data.enabled],
    modelIdOverride: [existing.model_id_override, data.model_id_override],
    generationConfigOverride: [existing.generation_config_override, generationConfigOverride],
    versionOverride: [existing.version_override, data.version_override],
    connectionOverrides: [existing.connection_overrides, connectionOverrides],
    dependencyOverrides: [existing.dependency_overrides, data.dependency_overrides],
    actorType: [existingActor.type, actor?.type],
    actorId: [existingActor.id, actor?.id],
  });
  return {
    write: {
      name: data.name,
      cronExpression: data.cron_expression,
      timezone: data.timezone,
      message: data.message,
      input: data.input,
      enabled: data.enabled,
      modelIdOverride: data.model_id_override,
      generationConfigOverride,
      versionOverride: data.version_override,
      connectionOverrides,
      dependencyOverrides: data.dependency_overrides,
      judgedGovernance,
      actor,
    },
    warnings,
    audit: diff && {
      action: "schedule.updated",
      resourceType: "schedule",
      resourceId: existing.id,
      ...diff,
    },
  };
}
