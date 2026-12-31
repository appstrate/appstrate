// SPDX-License-Identifier: Apache-2.0

/**
 * Shared run pipeline — the common tail of "build context → pre-run hooks → create run → execute".
 * Used by every launch of a hosted run: `launchRun` and the scheduler's `triggerScheduledRun`.
 */

import {
  bundleSkills,
  childDeadline,
  childScopeRefusal,
  specApiAccess,
  specTools,
  type ParentScope,
  type RunTreeLaunch,
} from "./run-tree.ts";
import { launchChildRun } from "./run-tree-launch.ts";
import { sharedSandboxRefusal, type SharedSandbox } from "./run-loop/shared-sandbox.ts";
import type { RecordedMessage, ReportedMessage } from "@appstrate/core/agent-message";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { LaunchOrigin } from "../lib/internal-dispatch.ts";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import type { ModelPayer } from "@appstrate/core/model-payer";
import type { LeftOutFile, RunLauncher } from "@appstrate/afps-runtime/bundle";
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
import type { ConversationMove } from "./agent-conversations.ts";
import { createRun, recordRunUnavailableTools } from "./state/runs.ts";
import { warningStep } from "./state/transcript.ts";
import { assistantOwner } from "./assistant/lock.ts";
import { synthesiseFinalize } from "./run-event-ingestion.ts";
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
import type {
  IntegrationManifestCache,
  ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import {
  freezeRunSpawnDependencies,
  seedPinnedIntegrationManifests,
} from "./run-integration-versions.ts";
import { extractRunAgentDenorm } from "../lib/package-helpers.ts";
import {
  type ResolvedConnectionMap,
  type RunIntegrationUnbound,
} from "@appstrate/core/integration";
import type { ModelCost } from "@appstrate/core/module";
import { assertSandboxBackend } from "./orchestrator/sandbox-backends.ts";
import { assertRunCapacityReady } from "./orchestrator/agent-runtime-readiness.ts";
import { ApiError, type ResolutionFieldError } from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import type { ConnectOfferPolicy } from "../lib/connect-offer-policy.ts";
import type { LaunchSpacesLookup } from "../lib/launch-spaces.ts";
import type { AppstrateRunPlan, FileReference } from "./run-launcher/types.ts";
import type { RunContinuation } from "./run-continuation.ts";
import {
  APPSTRATE_TOOLS_NOT_GIVEN,
  launchPlatformCeiling,
  selectedAppstrateTools,
  type LaunchedFrom,
} from "./platform-ceiling.ts";
import { preflightGateApiError, runPreflightGates } from "./run-preflight-gates.ts";
import { bundledSkillsFillContextWarnings, hostedLaunchWarnings } from "./skill-launch-warnings.ts";
import type { RunSize } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { runWithSpan } from "@appstrate/core/telemetry";
import {
  ModelGenerationError,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RunPipelineParams {
  runId: string;
  agent: LoadedPackage;
  orgId: string;
  actor: Actor | null;
  /**
   * Whose personal model credentials may serve the run, or `null` for none (a
   * schedule, an API key, a delegate): the door's `requestPayerUserId(c)`.
   */
  payerUserId: string | null;
  message?: RecordedMessage | null;
  /** See `ResolvedRequest.messageAuthored`. */
  messageAuthored?: boolean | null;
  /** See `LaunchRequest.reportedHistory`. */
  reportedHistory?: readonly ReportedMessage[] | null;
  input?: Record<string, unknown> | null;
  /** See `ResolvedRequest.authoredFields`. */
  authoredFields?: string[] | null;
  /** See `LaunchRequest.contextFiles`. */
  contextFiles?: readonly string[] | null;
  files?: FileReference[];
  /**
   * Staged uploads to materialize into durable `files` rows once the run
   * row exists (D1). The persisted `input` already references the pre-minted
   * `appfile://` ids; the row insert is deferred here because `files.run_id`
   * is a hard FK. Unset for scheduler runs.
   */
  pendingFiles?: PendingUploadMaterialization[];
  /**
   * The `appfile://` ids this run consumes as input — written as `file_links`
   * rows after `createRun` (the run is the FK'd consumer). Chaining-protection
   * ledger: a consumed doc survives its producer container's deletion via detach.
   * Unset for scheduler runs (no user input refs).
   */
  consumedFileIds?: string[];
  /** The files of earlier turns among `files`: linked like the inputs, which they are not. */
  givenBackFileIds?: string[];
  /** The files of earlier turns the run goes without: its message names them. */
  leftOutFiles?: readonly LeftOutFile[];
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
  /** What launched the run, for whether it holds Appstrate's own tools; absent: it does not. */
  launchedFrom?: LaunchedFrom;
  /**
   * The run is a child its parent launched with `start_run` (`run-tree-launch.ts`): it joins the
   * parent's tree, ends before the parent's deadline and, for an inline child (`parentScope`), its
   * scope is judged against the parent's.
   */
  runTree?: RunTreeLaunch;
  /** For an inline run a request of a loop launches: what its scope is judged against. */
  launcherScope?: ParentScope | null;
  /** The conversation the run joins (`previous_response_id`), as `resolveRunContinuation` judged it. */
  continuation?: RunContinuation | undefined;
  /** Who the run's result goes to, for a door its row does not tell (`AppstrateRunPlan.launchedBy`). */
  launchedBy?: RunLauncher | undefined;
  /** The calling application's tools, for this run alone: no child run is given them. */
  clientTools?: readonly ClientTool[] | undefined;
  /** How far its loop goes, for a door inside the platform: no public API field sets it. */
  loopLimits?: Pick<AppstrateRunPlan, "maxModelCalls" | "onDeadline"> | undefined;
  /** What the run's transcript opens on: the application's results of the calls handed over to it. */
  openingEntries?: readonly TranscriptEntryBody[] | undefined;
  /** How it answers the question of the run it continues. */
  answer?: QuestionOutcome | undefined;
  /** For a launch from the dashboard: the agent conversation it may be a message of. */
  conversation?: ConversationMove | undefined;
  /**
   * The resolver's launch-override layer: the caller's per-integration
   * connection sets for THIS run (`run_override`) or the firing schedule's
   * frozen ones (`schedule_override`). The run keeps them
   * (`runs.connection_overrides`): the schedule may change.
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
   * Per-call-graph memo for integration manifest fetches. A launch passes the
   * Map its preflight seeded, so the readiness pass, the connection-snapshot
   * pass, and the spawn resolver share one SELECT + Zod parse per
   * integration. The scheduler omits it and still gets intra-pipeline dedupe
   * via the default Map created below.
   */
  manifestCache?: IntegrationManifestCache;
}

// ---------------------------------------------------------------------------
// Preflight — shared by every launch of a saved agent
// ---------------------------------------------------------------------------

/**
 * Validate agent readiness against the PINNED integration manifests.
 * Shared by `savedAgentDefinition`, `POST /runs/remote` and the scheduler's `triggerScheduledRun`.
 *
 * Returns the launch response's `warnings`.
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
   * own and applies no timeout: no `skill_scripts_need_sandbox`, no `timeout_capped`.
   */
  remoteRunner?: true;
  noServeWithoutConnection?: boolean;
}): Promise<ResolutionFieldError[]> {
  const { agent, spaceId, orgId, actor } = params;

  // Readiness judges the integration versions the run will spawn, never the author's working copy:
  // both read them through this memo, the caller's own when it gives one.
  //
  // Seeding refuses nothing. A pin that resolves to nothing stays unseeded, readiness reports the
  // cause a reader can act on (an inactive integration, a missing connection), and the kickoff
  // answers the 422 (`freezeRunSpawnDependencies`).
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
    ...(await hostedLaunchWarnings({
      agent,
      orgId,
      dependencyOverrides: params.dependencyOverrides ?? null,
      manifestCache,
    })),
  ];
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
 *
 * Returns the launch warnings only the built run can tell, beside its preflight's.
 */
export async function prepareAndExecuteRun(
  params: RunPipelineParams,
): Promise<ResolutionFieldError[]> {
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
  // Per-call-graph manifest memo: reuse the caller's Map, seeded by its
  // preflight, or create one scoped to this pipeline invocation (scheduler) so
  // Step 2's snapshot pass and Step 3's spawn resolver still dedupe between them.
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
      // The platform hosts this run (its loop, and its sandbox when it has
      // one), so it funds the compute whatever credential the model uses.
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
        leftOutFiles: params.leftOutFiles,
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
    // error BEFORE the run starts, never a silent draft fallback.
    // Anything left unmapped reaches the global handler as an opaque
    // `500 internal_error` with no detail.
    const mapped = toBundleApiError(err);
    if (mapped) throw mapped;
    throw err;
  }

  // --- Step 3b: An inline run's scope against its launcher's, a child's sandbox and deadline ---
  const parentScope = params.runTree?.parentScope ?? params.launcherScope;
  const refusal =
    parentScope &&
    childScopeRefusal(parentScope, {
      integrationVersions: resolvedIntegrationVersions,
      tools: specTools(plan.integrations ?? []),
      apiAccess: specApiAccess(plan.integrations ?? []),
      skills: bundleSkills(plan.bundle),
      connections: resolvedConnections,
    });
  if (refusal) throw refusal;
  let sharedSandbox: SharedSandbox | undefined;
  let deadlineAt: number | undefined;
  if (params.runTree) {
    const { parentDeadlineAt, workspace } = params.runTree;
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

  const appstrateTools = selectedAppstrateTools(plan.integrations ?? []);
  const platformCeiling =
    appstrateTools.length > 0
      ? await launchPlatformCeiling({
          orgId,
          spaceId,
          packageId: agent.id,
          actor,
          selected: appstrateTools,
          launchedFrom: params.launchedFrom ?? { byLoop: false, ceiling: null },
        })
      : null;

  // --- Step 4: Create run record ---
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
        message: params.message,
        messageAuthored: params.messageAuthored,
        reportedHistory: params.reportedHistory,
        input: input ?? null,
        authoredFields: params.authoredFields,
        contextFiles: params.contextFiles,
        scheduleId,
        versionLabel: versionLabel ?? undefined,
        versionRef,
        modelLabel,
        modelSource,
        modelId: plan.llmConfig.aliasId,
        inferenceRoute: inferenceRouteOf(plan.llmConfig),
        // Kickoff pricing snapshot — see `run-context-builder.ts`. Persisted on
        // the run row so the runner's ledger row is priced and classified from it,
        // never from the cost the loop reports.
        modelCost,
        generationConfig,
        generationConfigOverride: params.generationConfigOverride ?? null,
        apiKeyId,
        launchOrigin: params.runTree?.origin ?? params.launchOrigin,
        platformCeiling,
        treeParentRunId: params.runTree?.origin.runId,
        continuation: params.continuation,
        clientTools: params.clientTools,
        openingEntries: params.openingEntries,
        answer: params.answer,
        conversation: params.conversation,
        agentScope: agentDenorm.scope,
        agentName: agentDenorm.name,
        dependencyOverrides: params.dependencyOverrides ?? null,
        runOrigin: "platform",
        connectionOverrides: params.launchOverrides?.ids ?? null,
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
        givenBackFileIds: params.givenBackFileIds,
        pendingFiles: params.pendingFiles,
      },
    ),
  );
  const createMs = Date.now() - createStart;

  // Materialize the run's staged uploads into durable `files` rows now the
  // run row exists (deferred from `request-files.ts` by the `files.run_id`
  // FK). NOT best-effort: the persisted run input references these file
  // ids, so a materialization failure would leave a broken run. The batch is
  // rolled back, the run failed here, and the error rethrown for the caller.
  if (params.pendingFiles?.length) {
    if (actor) {
      try {
        await materializeRunUploads(
          { orgId, spaceId },
          actor,
          runId,
          agent.id,
          params.pendingFiles,
        );
      } catch (err) {
        // Its loop has not started: `synthesiseFinalize` fires the terminal
        // broadcast like any other terminal transition.
        await synthesiseFinalize(runId, {
          status: "failed",
          error: { message: "Failed to persist input files" },
        }).catch((finErr) => {
          logger.warn("failed to mark run failed after materialization error", {
            runId,
            error: getErrorMessage(finErr),
          });
        });
        throw err;
      }
    } else {
      // Invariant: an actor-less run should never carry pending uploads
      // (`request-files.ts` only stages them for a real actor). Unreachable today, but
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
  // starts without (`warn`; `info` for an absence somebody chose), per stored generation setting the
  // model refuses, for a model pin that no longer loads, for loaded skills that fill the context,
  // and for the Appstrate tools an agent selects and this run does not hold. Without them a
  // degraded run is indistinguishable from a healthy one. The loop stores them right after the
  // message that launches the run, so its transcript opens on that message.
  const skillsWarnings = bundledSkillsFillContextWarnings(
    plan.bundle,
    plan.llmConfig.contextWindow,
  );
  const launchSteps = [
    ...droppedIntegrationSteps(droppedIntegrations, integrationsUnbound),
    ...droppedGenerationSettingSteps(modelLabel, droppedGenerationSettings),
    ...modelFallbackSteps(modelLabel, unavailablePinnedModelId),
    ...skillsWarnings.map(({ code, message }) => warningStep(code, message)),
    ...(appstrateTools.length > 0 && !platformCeiling
      ? [
          warningStep(
            "appstrate_tools_not_given",
            APPSTRATE_TOOLS_NOT_GIVEN,
            {},
            // An assistant selects them for its conversations: a run without them is as it should be.
            (await assistantOwner(agent.id)) === null ? "warn" : "info",
          ),
        ]
      : []),
  ];
  await recordRunUnavailableTools(orgId, runId, unavailableTools);

  // --- Step 5: Fire-and-forget execution ---
  executeAgentInBackground({
    runId,
    orgId,
    spaceId,
    agent,
    context,
    plan: {
      ...plan,
      ...params.loopLimits,
      ...(params.launchedBy ? { launchedBy: params.launchedBy } : {}),
      ...(params.clientTools?.length ? { clientTools: params.clientTools } : {}),
      ...(params.message ? { message: params.message } : {}),
      ...(params.reportedHistory ? { reportedHistory: params.reportedHistory } : {}),
    },
    integrationsUnbound,
    payerUserId,
    launchChild: launchChildRun,
    ...(sharedSandbox ? { sharedSandbox } : {}),
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    launchSteps,
    ...(params.continuation ? { continuation: params.continuation } : {}),
  }).catch((err) => {
    logger.error("Unhandled error in background run", {
      runId,
      error: getErrorMessage(err),
    });
  });
  return skillsWarnings;
}
