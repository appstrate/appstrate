// SPDX-License-Identifier: Apache-2.0

import type { ModelPayer } from "@appstrate/core/model-payer";
import type { AppstrateRunPlan, FileReference } from "./run-launcher/types.ts";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import type { LoadedPackage } from "../types/index.ts";
import { signRunToken } from "../lib/run-token.ts";
import {
  CHECKPOINT_KEY,
  getCheckpoint,
  listPinnedSlots,
  scopeFromActor,
} from "./state/package-persistence.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import type { Actor } from "../lib/actor.ts";
import { buildAgentPackage } from "./package-storage.ts";
import { getLatestVersionInfo } from "./package-versions.ts";
import { resolveProxy } from "./org-proxies.ts";
import { clampToBackingLevel, requireBoundModel, type ModelCascade } from "./org-models.ts";
import {
  resolveIntegrationSpawns,
  type DroppedIntegration,
  type UnavailableSelectedTool,
} from "./integration-spawn-resolver.ts";
import { appendRunLog } from "./state/runs.ts";
import type { OrgScope } from "../lib/scope.ts";
import { logger } from "../lib/logger.ts";
import {
  DEFAULT_RUN_TIMEOUT_SECONDS,
  effectiveRunSize,
  getPlatformRunLimits,
  resolveAgentResources,
} from "./run-limits.ts";
import type { RunSize } from "@appstrate/db/schema";
import type {
  IntegrationManifestCache,
  ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import type { ResolvedConnectionMap, RunIntegrationUnbound } from "@appstrate/core/integration";
import type { ModelCost } from "@appstrate/core/module";
import { getExecutionMode } from "../infra/mode.ts";
import { orchestratorAgentResources } from "./orchestrator/registry.ts";
import {
  reconcileModelGenerationSettings,
  resolveModelGenerationSettings,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";

export class ModelNotConfiguredError extends Error {
  constructor() {
    super("No LLM model configured for this organization");
    this.name = "ModelNotConfiguredError";
  }
}

/**
 * Raised at kickoff when the resolved model carries no usable secret — an
 * empty/whitespace API key (or OAuth access token). Shipped provider shapes
 * all send the key as a header/query param, so an empty key reaches the
 * upstream as an unauthenticated request: the LLM call 401s and the Pi SDK
 * retries silently, leaving the run stuck in `running` with `error: null`
 * until the 30-min ceiling or a manual cancel (the failure mode this guards).
 *
 * Failing fast here — before the `runs` row is even created — turns that
 * silent hang into a deterministic 400 with a clear code.
 */
export class ModelCredentialMissingError extends Error {
  /** Resolved model label, surfaced in the error detail for operator triage. */
  readonly modelLabel: string;
  constructor(modelLabel: string) {
    super(
      `Model '${modelLabel}' has no API key configured — set a key on its provider credential before running`,
    );
    this.name = "ModelCredentialMissingError";
    this.modelLabel = modelLabel;
  }
}

/**
 * True when a resolved model carries a usable inference secret. Pure +
 * exported for unit testing. An empty or whitespace-only `apiKey` (which is
 * also where a decrypted OAuth access token lands) means the run would hit
 * the provider unauthenticated — treated as "not usable".
 */
export function modelCredentialIsPresent(model: { apiKey: string }): boolean {
  return model.apiKey.trim().length > 0;
}

/**
 * Build the AFPS {@link ExecutionContext} + platform {@link AppstrateRunPlan}
 * for a run. Shared by the run route and the scheduler.
 */
export async function buildRunContext(params: {
  runId: string;
  agent: LoadedPackage;
  orgId: string;
  spaceId: string;
  actor: Actor | null;
  input?: Record<string, unknown>;
  files?: FileReference[];
  /** The models asked for, in order (`resolveModelCascade`'s candidates); defined with the caller's own settings. */
  modelIds?: readonly string[];
  /** The model resolved for `modelIds` and the payer, admitted by the caller's gate. */
  modelCascade: ModelCascade;
  /** Persisted agent defaults; undefined asks this service to load them. */
  generationConfig?: ModelGenerationSettings | null;
  /** Invocation layer; null/omitted fields inherit the agent defaults. */
  generationConfigOverride?: ModelGenerationSettings | null;
  /** Set for a scheduled fire: its stored override is reconciled, not refused. */
  scheduleId?: string;
  /** The proxies asked for, in order (`resolveProxy`'s candidates); undefined asks this service to load them. */
  proxyIds?: readonly string[];
  /** Persisted run size; undefined asks this service to load it. */
  runSize?: RunSize | null;
  overrideVersionLabel?: string;
  /**
   * Per-run dependency version overrides — `{ "@scope/name": "draft"
   * | "<spec>" }`. Forwarded into `buildAgentPackage` so a single run can opt
   * a skill out of the published-only resolution (the skill edit loop). Null /
   * omitted resolves the manifest pins verbatim against published versions.
   */
  dependencyOverrides?: Record<string, string> | null;
  /**
   * The integration versions this run FROZE (`freezeRunSpawnDependencies`).
   * The bundle carries each integration at exactly this version.
   */
  resolvedIntegrationVersions: ResolvedIntegrationVersionMap;
  /**
   * W3C `traceparent` of the spawning request — forwarded into the
   * runtime so its outbound HTTP traffic becomes child spans of the
   * platform's trace. Optional: callers from background workers
   * (scheduler) leave it unset and the runtime mints a fresh trace.
   */
  traceparent?: string;
  resolvedConnections?: ResolvedConnectionMap | null;
  /**
   * Per-call-graph memo for integration manifest fetches — threaded into the
   * spawn resolver so it reuses the manifests already loaded by the readiness
   * and connection-snapshot passes within the same run trigger.
   */
  manifestCache?: IntegrationManifestCache;
}): Promise<{
  context: ExecutionContext;
  plan: AppstrateRunPlan;
  agentPackage: Buffer | null;
  versionLabel: string | null;
  versionRef: string;
  proxyLabel: string | null;
  modelLabel: string;
  modelSource: ModelPayer;
  modelCost: ModelCost | null;
  generationConfig: ModelGenerationSettings;
  /** The size the plan was sized to, after the operator ceiling: what the caller records on the run. */
  runSize: RunSize;
  /**
   * Integrations the agent declared that this run will start WITHOUT (not
   * active / not connected / unresolvable). Empty on the happy path. The
   * caller MUST surface these — see {@link recordDroppedIntegrations}.
   */
  droppedIntegrations: DroppedIntegration[];
  /** Selected tools the space blocks, removed from the spawn: the caller stamps them on the run. */
  unavailableTools: UnavailableSelectedTool[];
  /**
   * Stored generation settings (space defaults, a schedule's override) that
   * `modelLabel`'s model refuses, dropped for this run. The caller MUST surface
   * these — see {@link recordDroppedGenerationSettings}.
   */
  droppedGenerationSettings: DroppedGenerationSetting[];
  /** The model pin this run fell back from — see {@link recordModelFallback}. */
  unavailablePinnedModelId: string | null;
  /** The proxy pin this run fell back from — see {@link recordProxyFallback}. */
  unavailablePinnedProxyId: string | null;
}> {
  const { runId, agent, orgId, spaceId, actor, input, files } = params;

  // Skip getPackageSettingsInForce when all values are already provided by the caller (from preflight)
  const skipSettingsFetch =
    params.modelIds !== undefined &&
    params.proxyIds !== undefined &&
    params.generationConfig !== undefined &&
    params.runSize !== undefined;

  // Resolve any declared `dependencies.integrations` into
  // ready-to-spawn specs (manifest + bundle bytes + delivery env with
  // live credentials). Kicked off FIRST: its inputs are all available at
  // entry and it is the slowest independent chain (storage fetch +
  // credential decrypt + possible OAuth refresh), so it runs concurrently
  // with the settings/checkpoint/bundle and model/proxy resolution below
  // instead of serializing after them. A per-integration failure does NOT
  // fail the run — "run with what you have" is a supported product mode (the
  // agent-page picker models unconnected integrations explicitly) — but it is
  // not silent either: the resolver returns every drop and this function
  // hands it back as `droppedIntegrations`, which the pipeline persists as a
  // run log (`warn`, `info` for an unbound one) once the run row exists. The resolver reads the version
  // from `dependencies.integrations[id]` (§4.1) and the tool/scope selection
  // from `integrations_configuration[id]` (§4.4).
  const integrationSpawnsPromise = resolveIntegrationSpawns({
    orgId,
    spaceId,
    actor,
    agentManifest: agent.manifest as Record<string, unknown>,
    resolvedConnections: params.resolvedConnections ?? null,
    integrationVersions: params.resolvedIntegrationVersions,
    ...(params.manifestCache ? { manifestCache: params.manifestCache } : {}),
  });
  // Guard against an unhandled rejection when a step below throws before
  // the spawn resolution is awaited; the await further down still surfaces
  // the original error.
  integrationSpawnsPromise.catch(() => {});

  // Step 1: load all independent data in parallel
  const persistenceScope = scopeFromActor(actor);
  const [spaceSettings, previousCheckpoint, agentPackageResult, latestVersion, pinnedSlotRows] =
    await Promise.all([
      skipSettingsFetch ? null : getPackageSettingsInForce({ orgId, spaceId }, agent.id),
      getCheckpoint(agent.id, spaceId, persistenceScope),
      buildAgentPackage(agent, orgId, {
        integrationVersions: params.resolvedIntegrationVersions,
        ...(params.manifestCache ? { manifestCache: params.manifestCache } : {}),
        dependencyOverrides: params.dependencyOverrides ?? null,
      }),
      params.overrideVersionLabel
        ? null
        : agent.source !== "system"
          ? getLatestVersionInfo(agent.id).catch(() => null)
          : null,
      // Named pinned slots (any non-null key, EXCEPT "checkpoint" which is
      // already loaded above as `previousCheckpoint`). Renders in the prompt's
      // `## Pinned Slots` section so cross-run state under custom keys is
      // visible to the agent. Honors the documented contract: `pin({key, ...})`
      // with any key produces a slot rendered in this prompt on every run.
      listPinnedSlots(agent.id, spaceId, persistenceScope),
    ]);

  const agentPackage = agentPackageResult.zip;
  const { bundle } = agentPackageResult;

  // Step 2: resolve the proxy with cascade (the model was resolved by the caller)
  const { proxy: proxyResult, unavailableProxyId: unavailablePinnedProxyId } = await resolveProxy(
    orgId,
    agent.id,
    params.proxyIds ?? spaceSettings?.proxyIds ?? [],
  );
  // Resolved once, by the caller, before the admission gate: the run spends the
  // credential the gate admitted.
  const { modelCascade } = params;

  if (!modelCascade) {
    throw new ModelNotConfiguredError();
  }
  // The pipeline refused an unbound model before admission; this narrows the type.
  const modelResult = requireBoundModel(modelCascade.model, null);

  // Fail-fast on a resolved-but-keyless model. A system stub
  // (`SYSTEM_PROVIDER_KEYS` with an empty `apiKey`) or a credential whose
  // secret decrypted to "" passes the `!modelResult` check above yet would
  // hang the run on an unauthenticated upstream call. Reject at kickoff so
  // the caller gets a clean 400 instead of a run silently stuck in `running`.
  if (!modelCredentialIsPresent(modelResult)) {
    throw new ModelCredentialMissingError(modelResult.label);
  }

  const { unavailableModelId: unavailablePinnedModelId } = modelCascade;

  const proxyUrl = proxyResult?.url ?? null;
  const proxyLabel = proxyResult?.label ?? null;
  const modelLabel = modelResult.label;
  const modelSource = modelResult.credentialSource;
  // The rates the run LAUNCHES with — the same object `buildRuntimePiEnv`
  // serialises into `MODEL_COST`. Persisted on `runs.model_cost` so the runner's
  // ledger row can be classified server-side: the container reports the cost, so
  // only a platform-side snapshot can say whether that number was backed by real
  // rates. `null` when the model resolved to none (catalog miss + no
  // `org_models.cost` override) — which is exactly the run whose `$0.00` would
  // otherwise read as "free".
  const modelCost = modelResult.cost ?? null;
  // Stored layers (space defaults, a schedule's override) drop what the model
  // refuses — a Pi bump must not break them; only a request's override is refused.
  const storedDefaults = params.generationConfig ?? spaceSettings?.generationConfig ?? {};
  const storedLayers = params.scheduleId
    ? { ...storedDefaults, ...withoutInherited(params.generationConfigOverride) }
    : storedDefaults;
  const generationDefaults = reconcileModelGenerationSettings(storedLayers, modelResult.generation);
  const requestOverride = params.scheduleId ? null : params.generationConfigOverride;
  // A key the request sets supersedes its stored value, so that drop is moot.
  const overridden = withoutInherited(requestOverride);
  // Null means "inherit": reconcile keeps it, so only set values can drop.
  const droppedGenerationSettings: DroppedGenerationSetting[] = Object.entries(
    storedLayers,
  ).flatMap(([setting, value]) =>
    value != null && !(setting in generationDefaults) && !(setting in overridden)
      ? [{ setting, value }]
      : [],
  );
  if (droppedGenerationSettings.length > 0) {
    logger.warn("Stored generation settings refused by the model, dropped for this run", {
      ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
      dropped: droppedGenerationSettings.map((entry) => entry.setting),
    });
  }
  const generationConfig = resolveModelGenerationSettings({
    capabilities: modelResult.generation,
    defaults: generationDefaults,
    override: requestOverride,
  });

  // Step 3: resolve the persisted version display fields.
  let versionLabel: string | null = params.overrideVersionLabel ?? null;
  let versionRef = params.overrideVersionLabel ?? "draft";
  if (!params.overrideVersionLabel && latestVersion) {
    versionLabel = latestVersion.version;
    const updatedAt = agent.updatedAt ?? new Date();
    versionRef = updatedAt > latestVersion.createdAt ? "draft" : latestVersion.version;
  }

  // Collapse pinned slot rows to a key→content map. We exclude `checkpoint`
  // (already surfaced as `context.checkpoint` and rendered as `## Checkpoint`)
  // and rely on the desc-by-updatedAt order from `listPinnedSlots` for
  // last-write-wins: when both an actor-specific and a shared row exist for
  // the same key, the most recently written one is kept regardless of scope.
  // Visibility itself is already enforced upstream by `buildVisibilityFilter`
  // (the caller's scope determines which rows are eligible).
  const pinnedSlots: Record<string, unknown> = {};
  for (const row of pinnedSlotRows) {
    if (row.key === CHECKPOINT_KEY) continue;
    if (!(row.key in pinnedSlots)) pinnedSlots[row.key] = row.content;
  }

  // Step 4: assemble AFPS execution context + platform plan
  const context: ExecutionContext = {
    runId,
    input: input ?? {},
    // No memories enter the prompt; archive memories load via the
    // `recall_memory` tool on demand.
    memories: [],
    ...(previousCheckpoint !== null ? { checkpoint: previousCheckpoint } : {}),
    ...(Object.keys(pinnedSlots).length > 0 ? { pinnedSlots } : {}),
    ...(params.traceparent ? { traceparent: params.traceparent } : {}),
  };

  // Converge the integration spawn resolution kicked off at entry.
  const {
    specs: integrationSpawns,
    dropped: droppedIntegrations,
    unavailable: unavailableTools,
  } = await integrationSpawnsPromise;

  const configuredRunSize = params.runSize !== undefined ? params.runSize : spaceSettings?.runSize;
  const backendResources = orchestratorAgentResources(getExecutionMode());
  const platformRunLimits = getPlatformRunLimits();
  const resources = resolveAgentResources(configuredRunSize, platformRunLimits, backendResources);
  const runSize = effectiveRunSize(configuredRunSize, platformRunLimits);

  const plan: AppstrateRunPlan = {
    bundle,
    rawPrompt: agent.prompt,
    llmConfig: modelResult,
    generationConfig: clampToBackingLevel(modelResult, generationConfig),
    runToken: signRunToken(runId),
    proxyUrl,
    // The manifest reaching here is already ceiling-clamped by
    // `runPreflightGates`; only the no-declaration default is left to apply.
    timeout: (agent.manifest.timeout as number | undefined) ?? DEFAULT_RUN_TIMEOUT_SECONDS,
    resources,
    files,
    ...(integrationSpawns.length > 0 ? { integrations: integrationSpawns } : {}),
    ...(droppedIntegrations.length > 0 ? { droppedIntegrations } : {}),
  };

  return {
    context,
    plan,
    agentPackage,
    versionLabel,
    versionRef,
    proxyLabel,
    modelLabel,
    modelSource,
    modelCost,
    generationConfig,
    runSize,
    droppedIntegrations,
    unavailableTools,
    droppedGenerationSettings,
    unavailablePinnedModelId,
    unavailablePinnedProxyId,
  };
}

/** A settings layer without its inheriting (null) fields. */
function withoutInherited(settings: ModelGenerationSettings | null | undefined) {
  return Object.fromEntries(
    Object.entries(settings ?? {}).filter(([, value]) => value != null),
  ) as ModelGenerationSettings;
}

/**
 * Run-log `event` name for a declared-but-not-spawned integration. Stable
 * (an operator/API consumer can filter on it) and singular — one row per
 * drop, so `data.integrationId` is never a list; drops of one bound set
 * share it and differ by `connectionLabel`.
 */
export const INTEGRATION_DROPPED_EVENT = "integration_dropped";

/** Absences somebody chose (an unbound cascade verdict, an empty tool selection): `info`, not `warn`. */
const CHOSEN_ABSENCES: ReadonlySet<string> = new Set(["integration_unbound", "no_tools_selected"]);

/**
 * Persist the degradation marker for each integration the run starts
 * without: one `run_logs` row per drop (`warn`; `info` when a cascade layer chose
 * no connection — `integration_unbound` in `unbound`, the run's resolver warnings), on the same
 * pg_notify → SSE path the container's own breadcrumbs use, so the gap is
 * visible on the run page instead of living only in server-side logs.
 *
 * Why it is NOT emitted inside {@link buildRunContext}, where the drops are
 * discovered: `run_logs.run_id` is a hard FK on `runs.id`, and the context is
 * built BEFORE `createRun` (the plan is an input to the run row). Writing
 * there would blow the FK. The pipeline therefore carries the list across the
 * create boundary and calls this right after.
 *
 * Best-effort by design, matching the sibling platform breadcrumbs: a failed
 * marker write must never fail a run that is otherwise ready to start. The
 * write failure is itself logged rather than swallowed.
 */
export async function recordDroppedIntegrations(
  scope: OrgScope,
  runId: string,
  dropped: readonly DroppedIntegration[],
  unbound: readonly RunIntegrationUnbound[] = [],
): Promise<void> {
  for (const entry of dropped) {
    const code =
      entry.reason === "unbound"
        ? unbound.find((u) => u.integrationId === entry.integrationId)?.code
        : undefined;
    const cause =
      entry.reason === "unbound"
        ? `has no connection bound to this run${code ? ` (${code})` : ""}`
        : `is declared by this agent but was not started (${entry.reason})` +
          (entry.detail ? `: ${entry.detail}` : "");
    await appendDropMarker(
      scope,
      runId,
      INTEGRATION_DROPPED_EVENT,
      `integration '${entry.integrationId}'` +
        (entry.connectionLabel ? ` (connection '${entry.connectionLabel}')` : "") +
        ` ${cause} — its tools are unavailable to this run`,
      {
        integrationId: entry.integrationId,
        reason: entry.reason,
        ...(code !== undefined ? { code } : {}),
        ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
        ...(entry.connectionLabel !== undefined ? { connectionLabel: entry.connectionLabel } : {}),
      },
      // A chosen absence, not a failure to start.
      CHOSEN_ABSENCES.has(code ?? entry.reason) ? "info" : "warn",
    );
  }
}

/**
 * Run-log `event` name for a stored generation setting the run's model
 * refuses. One row per setting, so `data.setting` is never a list.
 */
export const GENERATION_SETTING_DROPPED_EVENT = "generation_setting_dropped";

/** A stored setting the model refused, with the value it would have sent. */
export interface DroppedGenerationSetting {
  setting: string;
  value: NonNullable<ModelGenerationSettings[keyof ModelGenerationSettings]>;
}

/**
 * Same marker as {@link recordDroppedIntegrations}, for the stored generation
 * settings {@link buildRunContext} dropped: a scheduled fire has no user to
 * refuse, so the run proceeds and the owner learns why from its log.
 */
export async function recordDroppedGenerationSettings(
  scope: OrgScope,
  runId: string,
  model: string,
  dropped: readonly DroppedGenerationSetting[],
): Promise<void> {
  // One reason: the reconcile step does not say which rule refused the value
  // (unsupported setting, unsupported level, temperature vs reasoning).
  for (const { setting, value } of dropped) {
    const shown = typeof value === "string" ? `'${value}'` : String(value);
    await appendDropMarker(
      scope,
      runId,
      GENERATION_SETTING_DROPPED_EVENT,
      `generation setting '${setting}' = ${shown} is not accepted by model '${model}' — ignored for this run`,
      { setting, value, model, reason: "refused_by_model" },
    );
  }
}

export const MODEL_FALLBACK_EVENT = "model_fallback";

/** Same marker as {@link recordDroppedGenerationSettings}, for a model pin that no longer loads. */
export async function recordModelFallback(
  scope: OrgScope,
  runId: string,
  model: string,
  unavailablePinnedModelId: string | null,
): Promise<void> {
  if (!unavailablePinnedModelId) return;
  await appendDropMarker(
    scope,
    runId,
    MODEL_FALLBACK_EVENT,
    `the model set for this run ('${unavailablePinnedModelId}') is no longer usable — ` +
      `the run uses the model '${model}' instead`,
    { pinnedModelId: unavailablePinnedModelId, model, reason: "pinned_model_unavailable" },
  );
}

export const PROXY_FALLBACK_EVENT = "proxy_fallback";

/** Same marker, for a proxy pin that no longer loads: the run goes through the next level's, or none. */
export async function recordProxyFallback(
  scope: OrgScope,
  runId: string,
  proxy: string | null,
  unavailablePinnedProxyId: string | null,
): Promise<void> {
  if (!unavailablePinnedProxyId) return;
  await appendDropMarker(
    scope,
    runId,
    PROXY_FALLBACK_EVENT,
    `the proxy set for this run ('${unavailablePinnedProxyId}') is no longer usable — ` +
      (proxy
        ? `the run goes through the proxy '${proxy}' instead`
        : "the run goes through no proxy"),
    { pinnedProxyId: unavailablePinnedProxyId, proxy, reason: "pinned_proxy_unavailable" },
  );
}

/** Best-effort `warn` system row: a failed write is logged, never thrown. */
async function appendDropMarker(
  scope: OrgScope,
  runId: string,
  event: string,
  message: string,
  data: Record<string, unknown>,
  level: "info" | "warn" = "warn",
): Promise<void> {
  try {
    await appendRunLog(scope, runId, "system", event, message, { platform: true, ...data }, level);
  } catch (err) {
    logger.warn("failed to append drop marker run log", {
      runId,
      event,
      ...data,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
