// SPDX-License-Identifier: Apache-2.0

/**
 * Shared run pipeline — the common tail of "build context → pre-run hooks → create run → execute".
 * Used by both the POST /run route and the scheduler's triggerScheduledRun.
 */

import {
  bundleSkills,
  childDeadline,
  childScopeRefusal,
  specTools,
  type RunTreeLaunch,
} from "./run-tree.ts";
import { sharedSandboxRefusal, type SharedSandbox } from "./run-loop/shared-sandbox.ts";
import type { LaunchOrigin } from "@appstrate/core/module";
import type { ModelPayer } from "@appstrate/core/model-payer";
import { logger } from "../lib/logger.ts";
import {
  buildRunContext,
  droppedIntegrationSteps,
  droppedGenerationSettingSteps,
  modelFallbackSteps,
  type DroppedGenerationSetting,
  ModelNotConfiguredError,
  ModelCredentialMissingError,
} from "./run-context-builder.ts";
import type { DroppedIntegration, UnavailableSelectedTool } from "./integration-spawn-resolver.ts";
import { toBundleApiError } from "./run-launcher/bundle-error-mapping.ts";
import { createRun, recordRunUnavailableTools } from "./state/runs.ts";
import { materializeRunUploads, type PendingUploadMaterialization } from "./files.ts";
import { requireBoundModel, resolveModelCascade } from "./org-models.ts";
import { loadCredentialBinding } from "./model-providers/credentials.ts";
import { executeAgentInBackground } from "./run-launcher/execute-background.ts";
import { localSpecs } from "./run-launcher/prompt-builder.ts";
import { inferenceRouteOf } from "./run-launcher/subscription-run-policy.ts";
import { validateAgentReadiness } from "./agent-readiness.ts";
import { versionRefOf } from "./agent-version-resolver.ts";
import {
  resolveRunConnectionsOrError,
  sandboxMissingFor,
  type LaunchOverrides,
  type ServedWithoutConnection,
} from "./integration-connection-resolver.ts";
import {
  assertIntegrationVersionsResolved,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import { assertDependencyOverrideKeysDeclared } from "../lib/launch-schemas.ts";
import {
  type ResolvedConnectionMap,
  type RunIntegrationUnbound,
} from "@appstrate/core/integration";
import { parseScopedName } from "@appstrate/core/naming";
import type { ModelCost } from "@appstrate/core/module";
import { mintSinkCredentials } from "../lib/mint-sink-credentials.ts";
import { encrypt } from "@appstrate/connect";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { getEnv } from "@appstrate/env";
import { assertSandboxBackend } from "./orchestrator/sandbox-backends.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "./run-launcher/run-transport.ts";
import { assertRunCapacityReady } from "./orchestrator/agent-runtime-readiness.ts";
import { ApiError, type ResolutionFieldError } from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import type { ConnectOfferPolicy } from "../lib/connect-offer-policy.ts";
import type { LaunchSpacesLookup } from "../lib/launch-spaces.ts";
import type { FileReference } from "./run-launcher/types.ts";
import { preflightGateApiError, runPreflightGates } from "./run-preflight-gates.ts";
import { skillScriptWarnings } from "./skill-scripts-warning.ts";
import type { RunSize } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { runWithSpan } from "@appstrate/core/telemetry";
import {
  ModelGenerationError,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";

/**
 * Extract the denormalized @scope and display-name snapshot for a loaded
 * package. Stored on `runs.agent_scope` / `runs.agent_name` so the global
 * /runs view survives rename, delete, and inline-run compaction (after
 * which the manifest is NULLed).
 */
export function extractRunAgentDenorm(pkg: LoadedPackage): {
  scope: string | null;
  name: string | null;
} {
  const parsed = parseScopedName(pkg.id);
  const manifestName =
    typeof pkg.manifest.display_name === "string"
      ? pkg.manifest.display_name
      : typeof pkg.manifest.name === "string"
        ? pkg.manifest.name
        : null;
  return {
    scope: parsed?.scope ?? null,
    name: manifestName,
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RunPipelineParams {
  runId: string;
  agent: LoadedPackage;
  orgId: string;
  actor: Actor | null;
  /**
   * Whose personal model credentials may serve the run, or `null` for none (a
   * schedule, an API key, a delegate): the door's `requestPayerUserId(c)`.
   */
  payerUserId: string | null;
  input?: Record<string, unknown> | null;
  files?: FileReference[];
  /**
   * Staged uploads to materialize into durable `files` rows once the run
   * row exists (D1). The persisted `input` already references the pre-minted
   * `appfile://` ids; the row insert is deferred here because `files.run_id`
   * is a hard FK. Set by the POST /run route; unset for scheduler/inline runs.
   */
  pendingFiles?: PendingUploadMaterialization[];
  /**
   * The `appfile://` ids this run consumes as input — written as `file_links`
   * rows after `createRun` (the run is the FK'd consumer). Chaining-protection
   * ledger: a consumed doc survives its producer container's deletion via detach.
   * Set by the run routes; unset for scheduler runs (no user input refs).
   */
  consumedFileIds?: string[];
  /** The models asked for, in order: a per-run override, then the settings in force's (`modelIds`). */
  modelIds?: readonly string[];
  /** Persisted agent defaults resolved by preflight. */
  generationConfig?: ModelGenerationSettings | null;
  /** Raw manual/schedule invocation layer. */
  generationConfigOverride?: ModelGenerationSettings | null;
  /** Persisted run size resolved by preflight. */
  runSize?: RunSize | null;
  overrideVersionLabel?: string;
  /**
   * Per-run dependency version overrides. Threaded into
   * `buildRunContext` → `buildAgentPackage` and persisted verbatim on
   * `runs.dependency_overrides`. Null when the run resolved manifest pins.
   */
  dependencyOverrides?: Record<string, string> | null;
  /** Schedule ID — set only for scheduled runs. */
  scheduleId?: string;
  /** Space ID — required for all runs. */
  spaceId: string;
  /** API key ID that triggered the run (if auth via API key). */
  apiKeyId?: string;
  /** What launched the run in-process (`dispatchOrigin`); absent for every HTTP caller. */
  launchOrigin?: LaunchOrigin;
  /**
   * The run is a child its parent launched with `start_run` (`launchOrigin` names the parent,
   * `run-tree-launch.ts`): it joins the parent's tree, ends before the parent's deadline and,
   * for an inline child (`parentScope`), its scope is judged against the parent's.
   */
  runTree?: RunTreeLaunch;
  /**
   * The resolver's launch-override layer: the caller's per-integration
   * connection sets for THIS run (`run_override`, persisted on
   * `runs.connection_overrides` for the audit) or the firing schedule's frozen
   * ones (`schedule_override`, already on the schedule row).
   */
  launchOverrides?: LaunchOverrides | null;
  /**
   * W3C `traceparent` to seed the run-execution trace tree with: the parent
   * of the run's `appstrate.run.execute` span, which the run's loop runs
   * inside. Routes resolve this via `runTraceparent(c)`, which
   * honors `OTEL_TRUST_INCOMING_TRACE`: the inbound header only when trusted,
   * otherwise the in-process SERVER span. Background runners (scheduler) leave
   * it unset.
   */
  traceparent?: string;
  /** Resolved by `lib/runner-context.ts` from request headers + auth context. */
  runnerName?: string | null;
  runnerKind?: string | null;
  /**
   * Per-call-graph memo for integration manifest fetches. The run route
   * creates one Map and passes it to BOTH `resolveRunPreflight` and
   * `prepareAndExecuteRun` so the readiness pass, the connection-snapshot
   * pass, and the spawn resolver share one SELECT + Zod parse per
   * integration. Callers that omit it (scheduler, inline runs) still get
   * intra-pipeline dedupe via the default Map created below.
   */
  manifestCache?: IntegrationManifestCache;
}

// ---------------------------------------------------------------------------
// Preflight — shared by run route and scheduler
// ---------------------------------------------------------------------------

/**
 * Validate agent readiness against the PINNED integration manifests.
 * Shared by the POST /run route and the scheduler's triggerScheduledRun.
 *
 * Returns the launch response's `warnings`. The run settings
 * (model, generation config) are read by each origin from the
 * settings in force (`getPackageSettingsInForce`) it already loaded to resolve the input
 * layers — projecting them back through here only duplicated that read.
 *
 * Connection overrides are forwarded to readiness so a caller that
 * disambiguates a must_choose situation via `connection_overrides` on
 * the run body / schedule row gets past the readiness gate on retry
 * (otherwise readiness re-fires must_choose on the same N>1 candidate
 * set and the picker UX loop never exits).
 */
export async function resolveRunPreflight(params: {
  agent: LoadedPackage;
  /** `runs.version_ref` of `agent` (`versionRefOf`), named on the 409. */
  versionRef: string;
  spaceId: string;
  orgId: string;
  actor: Actor;
  launchOverrides?: LaunchOverrides | null;
  /**
   * The run's `dependency_overrides` — forwarded so the seeding below resolves
   * each integration to the SAME version the kickoff will. A run pinned to a
   * working copy (`{ "@x/y": "draft" }`) must have its readiness judged on that
   * working copy, not on the published version it is deliberately bypassing.
   */
  dependencyOverrides?: Record<string, string> | null;
  /**
   * Per-call-graph memo for integration manifest fetches — pass the same Map
   * given to `prepareAndExecuteRun` so the readiness pass shares its manifest
   * loads with the pipeline's snapshot + spawn passes. Omitting it is fine:
   * one is created below, because the seeding is not optional.
   */
  manifestCache?: IntegrationManifestCache;
  /**
   * Run-kickoff connect-link relay — forwarded to readiness verbatim.
   * Request paths pass `connectOfferPolicyFromRequest(c)`; the scheduler has no
   * request and no human to hand a link to, so it passes nothing.
   */
  connectOffers?: ConnectOfferPolicy | null;
  /** Request paths only, like `connectOffers`: forwarded to readiness verbatim. */
  launchSpaces?: LaunchSpacesLookup;
  /**
   * The run executes on a remote runner (`POST /api/runs/remote`), which has a workspace of its
   * own: no `skill_scripts_need_sandbox`.
   */
  remoteRunner?: true;
  noServeWithoutConnection?: boolean;
}): Promise<ResolutionFieldError[]> {
  const { agent, spaceId, orgId, actor } = params;

  // --- Seed the manifest memo with the PINNED integration manifests ---
  //
  // Readiness reads every declared integration's manifest twice over
  // (manifest-health gate, connection cascade), both
  // through this memo. Unseeded, `fetchIntegrationManifest` falls through to
  // `packages.draft_manifest` — so readiness judged manifest health, required
  // scopes and auth keys against the integration AUTHOR'S LIVE DRAFT, while
  // the kickoff gates it precedes (run-pipeline Step 2a/2b, run-creation) judge
  // them against the pinned published version.
  //
  // The damaging direction is the false negative: an integration whose pinned
  // version is perfectly satisfiable was refused because its author had since
  // tightened their working copy. On the run route that surfaces as a 409
  // naming scopes the version actually being run does not require. On the
  // SCHEDULER it is worse — `triggerScheduledRun` turns any ApiError from this
  // function into `failSchedule(...)`, so a background schedule with no user in
  // the loop stops firing because someone edited a draft.
  //
  // Seeding lives HERE, in the shared preflight, rather than in each caller:
  // both origins that use this function get it, and there is exactly one
  // seeding site to keep in step with the kickoff's.
  //
  // Deliberately the bare seeder and NOT `freezeRunSpawnDependencies`, even
  // though that is the pin's single enforcement point for a run. That function
  // is a GATE: calling it here would move its 422 (unsatisfiable /
  // never-published pin) and 400 (undeclared override key) ahead of EVERY
  // readiness check, so an agent whose integration is merely inactive,
  // disabled, or carrying an invalid draft manifest would stop reporting
  // `integration_not_active` / `integration_invalid_manifest` / `not_connected`
  // and report an unresolved dependency instead — measured at 9 of the 15 cases
  // in `runs-missing-connection.test.ts`. That is a defensible product
  // position (those runs cannot succeed either way) but it rewrites the
  // `missing_integration_connection` envelope the MissingConnectionsModal
  // consumes, and it would silently convert schedule failures from one cause to
  // another. `resolveRunIntegrationVersions` has NO throw path: ids it cannot
  // resolve are left unseeded and keep the pre-existing draft fallback, the
  // kickoff still raises the 422, and this function's throw behaviour is
  // byte-for-byte what it was.
  //
  // The caller's own Map is seeded when given (never a second one created
  // behind its back), so the route still shares one memo across preflight,
  // snapshot and spawn.
  const manifestCache = await seedPinnedIntegrationManifests({
    agent,
    orgId,
    dependencyOverrides: params.dependencyOverrides ?? null,
    manifestCache: params.manifestCache,
  });

  const warnings = await validateAgentReadiness({
    agent,
    versionRef: params.versionRef,
    orgId,
    spaceId,
    actor,
    ...(params.launchOverrides ? { launchOverrides: params.launchOverrides } : {}),
    manifestCache,
    ...(params.connectOffers ? { connectOffers: params.connectOffers } : {}),
    ...(params.launchSpaces ? { launchSpaces: params.launchSpaces } : {}),
    noServeWithoutConnection: params.noServeWithoutConnection,
  });
  if (params.remoteRunner) return warnings;
  return [
    ...warnings,
    ...(await skillScriptWarnings({
      agentManifest: agent.manifest as Record<string, unknown>,
      orgId,
      dependencyOverrides: params.dependencyOverrides ?? null,
      manifestCache,
    })),
  ];
}

/** The manifest memo seeded with the pinned integration manifests — see `resolveRunPreflight`. */
export async function seedPinnedIntegrationManifests(params: {
  agent: Pick<LoadedPackage, "manifest">;
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
  manifestCache?: IntegrationManifestCache;
  executor?: DbOrTx;
}): Promise<IntegrationManifestCache> {
  const manifestCache: IntegrationManifestCache = params.manifestCache ?? new Map();
  await resolveRunIntegrationVersions({
    agentManifest: params.agent.manifest as Record<string, unknown>,
    orgId: params.orgId,
    dependencyOverrides: params.dependencyOverrides,
    manifestCache,
    executor: params.executor,
  });
  return manifestCache;
}

// ---------------------------------------------------------------------------
// Spawn-dependency freeze — shared across origins
// ---------------------------------------------------------------------------

/**
 * Validate `dependency_overrides` keys and freeze every declared integration's
 * manifest version against PUBLISHED versions honoring its pin (+ overrides).
 *
 * The single point the integration pin is enforced for a run, shared by EVERY
 * origin — platform (`prepareAndExecuteRun`), scheduled (same), and remote
 * (`run-creation.createRun`). Shared, because an origin that does not freeze
 * versions serves the mutable draft on the credential path.
 *
 *   - Rejects an override KEY that names no declared skill/integration with a
 *     400 (the "fails silently on the key axis" trap the value gate can't see).
 *     Every HTTP launch surface has already made that refusal, BEFORE its own
 *     draft-authority gate, so this restates it for the one caller that arrives
 *     with no request behind it: the scheduler's fire.
 *   - Seeds the shared `manifestCache` (when given) so every kickoff reader
 *     threading it honors the pin with no per-caller change.
 *   - Throws a structured `dependency_unresolved` (422) on an unsatisfiable /
 *     never-published pin — never a silent draft fallback.
 *
 * Returns the frozen `{ version, source }` map to persist on
 * `runs.resolved_integration_versions`.
 */
export async function freezeRunSpawnDependencies(params: {
  agent: LoadedPackage;
  /**
   * The run's org — required tenant boundary for published-version
   * resolution (defense in depth against a cross-tenant reference).
   */
  orgId: string;
  dependencyOverrides?: Record<string, string> | null;
  manifestCache?: IntegrationManifestCache;
}): Promise<ResolvedIntegrationVersionMap> {
  // The same refusal the HTTP surfaces already made, restated for the callers
  // that reach here without one: the scheduler's fire, which runs with no
  // request. Idempotent by construction — a key this rejects never made it
  // past a launch route.
  assertDependencyOverrideKeysDeclared(
    params.agent.manifest as Record<string, unknown>,
    params.dependencyOverrides,
  );

  const resolved = await resolveRunIntegrationVersions({
    agentManifest: params.agent.manifest as Record<string, unknown>,
    orgId: params.orgId,
    dependencyOverrides: params.dependencyOverrides ?? null,
    manifestCache: params.manifestCache,
  });
  // Mapped here rather than by each caller: both origins call this outside the
  // try that maps bundle-layer errors, and an unmapped BundleError is a 500.
  try {
    return assertIntegrationVersionsResolved(resolved);
  } catch (err) {
    throw toBundleApiError(err) ?? err;
  }
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/**
 * Build run context, run module pre-checks, create run record, and fire-and-forget execution.
 *
 * Throws `ApiError` on validation / preflight failures (model not configured,
 * rate limit, concurrency, beforeUsage hook rejection) so the HTTP error handler
 * can surface RFC 9457 problem details directly. Background callers (scheduler)
 * catch `ApiError` to translate into their own failure semantics.
 */
export async function prepareAndExecuteRun(params: RunPipelineParams): Promise<void> {
  // Before anything is written: refused until the boot's run-capacity phase is
  // done (see `assertRunCapacityReady`).
  assertRunCapacityReady();
  const {
    runId,
    orgId,
    actor,
    input,
    files,
    modelIds,
    overrideVersionLabel,
    scheduleId,
    spaceId,
    apiKeyId,
    payerUserId,
  } = params;
  // Per-call-graph manifest memo: reuse the caller's Map (run route — shares
  // loads with its earlier `resolveRunPreflight` call) or create one scoped
  // to this pipeline invocation (scheduler / inline runs) so Step 2's
  // snapshot pass and Step 3's spawn resolver still dedupe between them.
  const manifestCache: IntegrationManifestCache = params.manifestCache ?? new Map();
  // Per-stage wall-clock timings — emitted as one structured line at the end so
  // the ~1.75 s pre-createRun pipeline is decomposable in prod without a tracer.
  const pipelineStart = Date.now();
  const spanAttributes = { "appstrate.run.id": runId, "appstrate.org.id": orgId };
  // --- Step 0: Resolve the model, once ---
  //
  // The admission gate and the run context share this resolution. A member-paid
  // model with no credential of the payer's is refused before the gate.
  const modelCascade = await resolveModelCascade(
    orgId,
    params.agent.id,
    modelIds ?? [],
    payerUserId,
  );
  if (modelCascade) requireBoundModel(modelCascade.model, payerUserId);
  const credentialSourceForGate = modelCascade?.model.credentialSource ?? null;

  // --- Step 1: Shared preflight gates (rate, concurrency, timeout cap,
  //     beforeUsage hook). Shared with the remote origin in run-creation.ts so
  //     drift across the two paths is impossible — one change surface.
  const gatesStart = Date.now();
  const gates = await runWithSpan("appstrate.run.gates", { attributes: spanAttributes }, () =>
    runPreflightGates({
      orgId,
      agent: params.agent,
      credentialSource: credentialSourceForGate,
      // This pipeline launches the run inside platform-operated isolation (a
      // sandbox container / microVM), so the platform funds its compute
      // whatever credential the model uses.
      executionPlane: "platform",
    }),
  );
  const gatesMs = Date.now() - gatesStart;
  if (!gates.ok) throw preflightGateApiError(gates.error);
  const { agent } = gates;

  // --- Step 2a: Integration manifest version snapshot ---
  //
  // Validate `dependency_overrides` keys and freeze every declared
  // integration's manifest version against PUBLISHED versions honoring its
  // `dependencies.integrations.<id>` pin (+ any `dependency_overrides`), BEFORE
  // the connection cascade and the spawn resolver run. Seeding the shared
  // `manifestCache` makes both honor the pin transparently; the frozen map is
  // persisted so the runtime credential path resolves the SAME version. An
  // unsatisfiable pin fails loud (422), never a silent draft spawn. Shared with
  // the remote origin (`run-creation.ts`) via `freezeRunSpawnDependencies`.
  const freezeStart = Date.now();
  const resolvedIntegrationVersions: ResolvedIntegrationVersionMap = await runWithSpan(
    "appstrate.run.freeze",
    { attributes: spanAttributes },
    () =>
      freezeRunSpawnDependencies({
        agent,
        orgId,
        dependencyOverrides: params.dependencyOverrides ?? null,
        manifestCache,
      }),
  );
  const freezeMs = Date.now() - freezeStart;

  // --- Step 2b: Connection resolution snapshot ---
  //
  // Apply the cascade (integration-connection-resolver.ts) once at kickoff so:
  //  - the spawn loader (run-context-builder) spawns the set the cascade bound,
  //  - the credentials route (sidecar MITM refresh) authorises only that set
  //    long after kickoff via runs.resolved_connections.
  //
  // Readiness already ran in resolveRunPreflight WITH the same overrides
  // (so the must_choose retry exits its loop). This second pass produces
  // the persisted resolution snapshot and re-checks under the current DB
  // state — any error here is hard 409: either the override points at an
  // invalid id (caller's mistake), or a race after readiness mutated DB
  // state (connection deleted / pin shifted). Either way the caller
  // needs structured feedback, not a silent fallback. The cascade reads the
  // pinned manifests seeded by Step 2a (auth keys / scopes match the spawn).
  // Its warnings repeat the preflight's; the run records them as `integrationsUnbound`.
  let resolvedConnections: ResolvedConnectionMap | null = null;
  let integrationsUnbound: RunIntegrationUnbound[] | undefined;
  let servedWithoutConnection: ServedWithoutConnection[] = [];
  let connectionsMs = 0;
  // An actor-less run leaves the connection snapshot null (nothing to pin).
  // Scheduled actor-less runs that declare integrations never reach here —
  // the scheduler fail-fasts first; other run paths always have an actor.
  if (actor) {
    const connectionsStart = Date.now();
    const outcome = await runWithSpan(
      "appstrate.run.connections",
      { attributes: spanAttributes },
      () =>
        resolveRunConnectionsOrError(
          {
            agentManifest: agent.manifest as Record<string, unknown>,
            packageId: agent.id,
            actor,
            scope: { orgId, spaceId },
            launchOverrides: params.launchOverrides ?? null,
            manifestCache,
          },
          versionRefOf(overrideVersionLabel),
        ),
    );
    connectionsMs = Date.now() - connectionsStart;
    if (!outcome.ok) throw outcome.error;
    resolvedConnections = outcome.resolved;
    integrationsUnbound = outcome.integrationsUnbound;
    servedWithoutConnection = outcome.servedWithoutConnection;
  }

  // A local integration the run carries has its tools in a sandbox: on an instance with no
  // sandbox backend the run is refused here, before any write or credential decrypt. The refusals
  // a member or an administrator can fix come first: a connection (the cascade above, which also
  // decides what the run carries) and the organization's model (`model_not_configured`, raised by
  // `buildRunContext`). A local integration the run starts without (nothing to bind, switched off
  // in the space) needs no sandbox.
  if (
    modelCascade &&
    (await sandboxMissingFor(
      agent.manifest as Record<string, unknown>,
      { resolved: resolvedConnections },
      manifestCache,
    ))
  ) {
    assertSandboxBackend();
  }

  // --- Step 3: Build run context ---
  let context;
  let plan;
  let versionLabel: string | null;
  let versionRef: string;
  let modelLabel: string;
  let modelSource: ModelPayer;
  let modelCost: ModelCost | null;
  let generationConfig: ModelGenerationSettings;
  let runSize: RunSize;
  // Declared integrations this run will start WITHOUT. Persisted as `warning` steps
  // after `createRun` below — the `transcript_entries.run_id` FK forbids writing them
  // any earlier.
  let droppedIntegrations: DroppedIntegration[];
  let unavailableTools: UnavailableSelectedTool[];
  let droppedGenerationSettings: DroppedGenerationSetting[];
  let unavailablePinnedModelId: string | null;
  let contextMs: number;
  const contextStart = Date.now();
  try {
    ({
      context,
      plan,
      versionLabel,
      versionRef,
      modelLabel,
      modelSource,
      modelCost,
      generationConfig,
      runSize,
      droppedIntegrations,
      unavailableTools,
      droppedGenerationSettings,
      unavailablePinnedModelId,
    } = await runWithSpan("appstrate.run.context", { attributes: spanAttributes }, () =>
      buildRunContext({
        runId,
        agent,
        orgId,
        spaceId,
        actor,
        modelCascade,
        input: input ?? undefined,
        files,
        modelIds,
        generationConfig: params.generationConfig,
        generationConfigOverride: params.generationConfigOverride,
        scheduleId: params.scheduleId,
        runSize: params.runSize,
        overrideVersionLabel,
        dependencyOverrides: params.dependencyOverrides ?? null,
        resolvedIntegrationVersions,
        traceparent: params.traceparent,
        resolvedConnections,
        servedWithoutConnection,
        manifestCache,
      }),
    ));
    contextMs = Date.now() - contextStart;
  } catch (err) {
    if (err instanceof ModelNotConfiguredError) {
      throw new ApiError({
        status: 400,
        code: "model_not_configured",
        title: "Bad Request",
        detail: err.message,
      });
    }
    if (err instanceof ModelCredentialMissingError) {
      throw new ApiError({
        status: 400,
        code: "model_credential_missing",
        title: "Bad Request",
        detail: err.message,
      });
    }
    if (err instanceof ModelGenerationError) {
      throw new ApiError({
        status: 400,
        code: err.code,
        title: "Unsupported Model Setting",
        detail: err.message,
      });
    }
    // Every bundle-layer failure over stored artifacts — an unresolved
    // dependency pin, an integrity mismatch, a signature-policy
    // rejection, a malformed archive — is translated into a coded RFC 9457
    // error BEFORE the container starts, never a silent draft fallback.
    // Anything left unmapped reaches the global handler as an opaque
    // `500 internal_error` with no detail.
    const mapped = toBundleApiError(err);
    if (mapped) throw mapped;
    throw err;
  }

  // --- Step 3b: A child run's scope, sandbox and deadline, against its parent's ---
  let sharedSandbox: SharedSandbox | undefined;
  let deadlineAt: number | undefined;
  if (params.runTree) {
    const { parentScope, parentDeadlineAt, workspace } = params.runTree;
    const refusal =
      parentScope &&
      childScopeRefusal(parentScope, {
        integrationVersions: resolvedIntegrationVersions,
        tools: specTools(plan.integrations ?? []),
        skills: bundleSkills(plan.bundle),
        connections: resolvedConnections,
      });
    if (refusal) throw refusal;
    if (workspace.mode === "shared") {
      const { sandbox } = workspace;
      const specs = localSpecs(plan);
      const unshared = sharedSandboxRefusal(sandbox, {
        specs,
        integrationVersions: resolvedIntegrationVersions,
      });
      if (unshared) throw unshared;
      if (sandbox) {
        sharedSandbox = sandbox;
        // It runs on the machine its owner's size gave: that size is the one it is told and recorded.
        if (specs.length > 0) {
          plan = { ...plan, resources: sandbox.owner.resources };
          runSize = sandbox.owner.runSize ?? runSize;
        }
      }
    }
    deadlineAt = childDeadline(parentDeadlineAt);
  }

  // --- Step 4: Mint the run's sink secret ---
  // Every run — platform and remote — goes through the same event ingestion, which opens a
  // run's sink from its row: the loop this process hosts reaches it in-process
  // (`openInProcessEventSink`), so only the secret is kept, never the URLs.
  const env = getEnv();
  const sinkCredentials = mintSinkCredentials({
    runId,
    appUrl: IN_PROCESS_PLATFORM_ORIGIN,
    ttlSeconds: env.REMOTE_RUN_SINK_DEFAULT_TTL_SECONDS,
  });

  // --- Step 5: Create run record (with sink state) ---
  const agentDenorm = extractRunAgentDenorm(agent);
  // The serving connection and its label as they read now, pinned together. An alias hides its backing.
  const pinnedCredentialId = plan.llmConfig.aliased ? null : (plan.llmConfig.credentialId ?? null);
  const modelConnectionLabel = pinnedCredentialId
    ? ((await loadCredentialBinding(orgId, pinnedCredentialId))?.label ?? null)
    : null;
  const createStart = Date.now();
  await runWithSpan("appstrate.run.create", { attributes: spanAttributes }, () =>
    createRun(
      { orgId, spaceId },
      {
        id: runId,
        packageId: agent.id,
        actor,
        input: input ?? null,
        scheduleId,
        versionLabel: versionLabel ?? undefined,
        versionRef,
        modelLabel,
        modelSource,
        modelId: plan.llmConfig.aliasId,
        inferenceRoute: inferenceRouteOf(plan.llmConfig),
        // Kickoff pricing snapshot — see `run-context-builder.ts`. Persisted on
        // the run row so the runner's ledger row (whose cost the container
        // computes) can be classified without trusting the container.
        modelCost,
        generationConfig,
        generationConfigOverride: params.generationConfigOverride ?? null,
        apiKeyId,
        launchOrigin: params.launchOrigin,
        joinsRunTree: params.runTree !== undefined,
        agentScope: agentDenorm.scope,
        agentName: agentDenorm.name,
        dependencyOverrides: params.dependencyOverrides ?? null,
        runOrigin: "platform",
        sinkSecretEncrypted: encrypt(sinkCredentials.secret),
        sinkExpiresAt: new Date(sinkCredentials.expiresAt),
        connectionOverrides:
          params.launchOverrides?.source === "run_override" ? params.launchOverrides.ids : null,
        resolvedConnections,
        integrationsUnbound,
        resolvedIntegrationVersions,
        runnerName: params.runnerName ?? null,
        runnerKind: params.runnerKind ?? null,
        // Model aliases: the run DTO (`state/runs.ts`)
        // emits `modelCredentialId` to any dashboard user who can read the run,
        // and a credential id cross-references — via GET /api/model-provider-
        // credentials → its provider and endpoint — straight to the backing.
        // Drop it for aliases; the operator audit trail already recorded the
        // create. Non-aliased runs keep it for the connections/credentials panel.
        modelCredentialId: pinnedCredentialId,
        modelConnectionLabel,
        runSize,
        sandboxEgress: plan.sandboxEgress ?? null,
        payerUserId: plan.llmConfig.payerUserId ?? null,
        consumedFileIds: params.consumedFileIds,
      },
    ),
  );
  const createMs = Date.now() - createStart;

  // Materialize the run's staged uploads into durable `files` rows now the
  // run row exists (deferred from the input-parser by the `files.run_id`
  // FK). NOT best-effort: the persisted run input references these file
  // ids, so a materialization failure would leave a broken run —
  // `materializeRunUploads` rolls back the partial batch, fails the run loudly
  // (via `synthesiseFinalize`), and rethrows, so the caller surfaces the error.
  if (params.pendingFiles?.length) {
    if (actor) {
      await materializeRunUploads({ orgId, spaceId }, actor, runId, agent.id, params.pendingFiles);
    } else {
      // Invariant: an actor-less run should never carry pending uploads (the
      // input-parser only stages them for a real actor). Unreachable today, but
      // silently skipping would strand the persisted `appfile://` references —
      // log loudly if it ever regresses.
      logger.warn("pending files dropped: run has no actor to attribute them to", {
        runId,
        pendingCount: params.pendingFiles.length,
      });
    }
  }

  logger.info("run pipeline timings", {
    runId,
    gatesMs,
    rateLimitMs: gates.timings.rateLimitMs,
    concurrencyMs: gates.timings.concurrencyMs,
    beforeUsageHookMs: gates.timings.beforeUsageHookMs,
    freezeMs,
    connectionsMs,
    contextMs,
    createMs,
    totalMs: Date.now() - pipelineStart,
  });

  // Degradation markers — one `warning` step per integration the agent declared but the run
  // starts without (`warn`; `info` when a layer chose none), per stored generation setting the
  // model refuses, and for a model pin that no longer loads. Without them a degraded run is
  // indistinguishable from a healthy one. The loop stores them right after the message that
  // launches the run, so its transcript opens on that message.
  const launchSteps = [
    ...droppedIntegrationSteps(droppedIntegrations, integrationsUnbound),
    ...droppedGenerationSettingSteps(modelLabel, droppedGenerationSettings),
    ...modelFallbackSteps(modelLabel, unavailablePinnedModelId),
  ];
  await recordRunUnavailableTools(orgId, runId, unavailableTools);

  // --- Step 6: Fire-and-forget execution ---
  executeAgentInBackground({
    runId,
    orgId,
    spaceId,
    agent,
    context,
    plan,
    modelSource,
    integrationsUnbound,
    ...(sharedSandbox ? { sharedSandbox } : {}),
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    launchSteps,
  }).catch((err) => {
    logger.error("Unhandled error in background run", {
      runId,
      error: getErrorMessage(err),
    });
  });
}
