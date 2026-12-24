// SPDX-License-Identifier: Apache-2.0

/** The launch of a saved agent by an HTTP request, whatever the wire format of its route. */

import type { Context } from "hono";
import type { RunLauncher } from "@appstrate/afps-runtime/bundle";
import type { ClientTool } from "@appstrate/core/client-tools";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { currentTraceparent, telemetryTrustsIncomingTrace } from "@appstrate/core/telemetry";
import { prefixedId } from "@appstrate/db/ids";
import type { AppEnv, LoadedPackage } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { connectOfferPolicyFromRequest } from "../lib/connect-offer-policy.ts";
import { internalError, invalidRequest, type ResolutionFieldError } from "../lib/errors.ts";
import { dispatchOrigin } from "../lib/internal-dispatch.ts";
import { assertConnectionOverridesAllowed } from "../lib/launch-schemas.ts";
import { launchSpacesLookup } from "../lib/launch-spaces.ts";
import {
  assertDependencyDraftOverridesAllowed,
  assertDraftSelectorAllowed,
} from "../lib/package-access.ts";
import { callerPermissions, callerSpaceGrant } from "../lib/permissions.ts";
import { continuesRun, type runVisibilityFilter } from "../lib/run-visibility.ts";
import { resolveRunnerContext } from "../lib/runner-context.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { resolveAgentRunVersion, versionRefOf } from "./agent-version-resolver.ts";
import { recordAuditFromContext, recordAuditsFromContext } from "./audit.ts";
import { openingResults, type ClientToolResult } from "./client-tool-results.ts";
import {
  parseRequestInput,
  resolveReplayedRun,
  type ParsedInput,
  type RunRequestBody,
} from "./input-parser.ts";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { requestPayerUserId } from "./model-providers/credential-chain.ts";
import { assertExplicitModelExists } from "./org-models.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import {
  previousContextUnavailable,
  resolveRunContinuation,
  type RunContinuation,
} from "./run-continuation.ts";
import { prepareAndExecuteRun, resolveRunPreflight } from "./run-pipeline.ts";
import { deleteRunWorkspace } from "./run-workspace-storage.ts";
import { filesConsumedEvents } from "./run-input-files.ts";
import { getRunFull } from "./state/runs.ts";

/**
 * Resolve the traceparent to seed the run-execution trace tree with, honoring
 * the same anti-spoof gate as the SERVER span. When the telemetry provider
 * trusts inbound traces (the observability module's `OTEL_TRUST_INCOMING_TRACE`)
 * we adopt the caller-supplied inbound header; when off we never trust it
 * — we fall back to the in-process SERVER span (via `currentTraceparent()`) so
 * the run spans stay in THIS process's trace instead of the unverified inbound
 * one. Returns `undefined` when no telemetry provider is installed or no span
 * is active, which makes the run span a fresh root (a no-op when telemetry is
 * off).
 */
export function runTraceparent(c: Context<AppEnv>): string | undefined {
  return telemetryTrustsIncomingTrace() ? c.get("traceparent") : currentTraceparent();
}

/** The files a launch was given, attributed like `run.triggered`, in one insert. */
export function recordFilesConsumed(c: Context<AppEnv>, runId: string, parsed: ParsedInput) {
  return recordAuditsFromContext(c, filesConsumedEvents(runId, parsed));
}

/** Read back a launch, replay or cancellation in the space that authorized it. */
export function readRunInRequestSpace(
  c: Context<AppEnv>,
  id: string,
  visibility?: ReturnType<typeof runVisibilityFilter>,
) {
  return getRunFull(c.get("orgId"), [callerSpaceGrant(c)], id, getActor(c), visibility);
}

interface AgentRunLaunch {
  /** The agent the route's guards loaded and found active in the space. */
  agent: LoadedPackage;
  /** The version selector; absent, the latest published version. */
  version: string | undefined;
  body: RunRequestBody & {
    rerun_from?: string | undefined;
    previous_response_id?: string | undefined;
  };
  /** The input, for a route that writes it from what the launched version takes; none for results alone. */
  inputFor?: (agent: LoadedPackage) => Record<string, unknown> | undefined;
  /** Who receives the run's result, when the launching route knows it. */
  launchedBy?: RunLauncher;
  /**
   * For a route that speaks for the application itself: the tools it executes, and its result of
   * every call the continued run handed over to it, each of which it owes. Any other route leaves
   * it out, and may continue such a run without its calls answered.
   */
  application?: { tools: readonly ClientTool[]; results: readonly ClientToolResult[] };
}

/** The conversation the launch joins: that of the run it names, or of the turn it replays. */
async function requestedContinuation(
  c: Context<AppEnv>,
  { agent, body }: AgentRunLaunch,
  overrideVersionLabel: string | undefined,
  replayed: Awaited<ReturnType<typeof resolveReplayedRun>>,
): Promise<RunContinuation | undefined> {
  const previousRunId = body.previous_response_id ?? replayed?.continued?.runId;
  // Replayed without the context it answered, a turn would mean something else.
  if (previousRunId === null) throw previousContextUnavailable(body.rerun_from!);
  if (previousRunId === undefined) return undefined;
  const permissions = callerPermissions(c);
  const actor = getActor(c);
  return resolveRunContinuation(getSpaceScope(c), {
    agent,
    overrideVersionLabel,
    previousRunId,
    mayContinue: (run) => continuesRun(permissions, actor, run),
  });
}

/** Launch the agent for the request's caller; resolves to the created run and its warnings. */
export async function launchAgentRun(c: Context<AppEnv>, launch: AgentRunLaunch) {
  const { agent, version, inputFor, launchedBy, application } = launch;
  let { body } = launch;
  const orgId = c.get("orgId");
  const spaceId = c.get("spaceId");
  const actor = getActor(c);

  if (body.previous_response_id !== undefined && body.rerun_from !== undefined) {
    throw invalidRequest(
      "`previous_response_id` and `rerun_from` are mutually exclusive — a replayed run continues the run it continued",
      "previous_response_id",
    );
  }

  // Omitted ⇒ the latest PUBLISHED version. The working copy is
  // opt-in via `version=draft`, and only for a caller who can WRITE the
  // agent — the resolver honours the selector, this decides who may name it
  // (plan decision 4).
  await assertDraftSelectorAllowed(c, agent.id, version);
  const { agent: effectiveAgent, overrideVersionLabel } = await resolveAgentRunVersion(
    agent,
    version,
  );

  if (inputFor) body = { ...body, input: inputFor(effectiveAgent) };

  // Same-agent gate for `rerun_from` — replaying another agent's run
  // input is rejected with 409 `rerun_agent_mismatch`.
  const replayed = await resolveReplayedRun(c, body, agent.id);
  // Before the input: a refused launch writes no file and consumes no upload.
  const continuation = await requestedContinuation(c, launch, overrideVersionLabel, replayed);
  const openingEntries = application
    ? await openingResults({ orgId }, continuation, application.results)
    : [];
  // The agent's input schema is for a message: results alone bring none.
  const answersAlone = openingEntries.length > 0 && body.input === undefined && !replayed;

  // Single canonical prefix — `run_` — shared with inline + remote origins.
  // Minted BEFORE input parsing so input files can be streamed straight
  // into this run's workspace namespace during consume (no buffering them in
  // API memory until the run row exists). The run row is still created later
  // with this same id.
  const runId = prefixedId("run");

  // Flips true the instant the pipeline launches (run row inserted, workload
  // dispatched). Past that point the run OWNS its workspace — a later failure
  // (e.g. the read-back below) must NOT delete a live run's input files.
  let launched = false;
  try {
    // The settings in force first: they carry the editor defaults and
    // the locked-field list the input resolution needs, and the readiness
    // preflight below reuses this same row (one read per trigger).
    const packageSettings = await getPackageSettingsInForce({ orgId, spaceId }, agent.id);

    const inputResult = await parseRequestInput(
      c,
      body,
      runId,
      effectiveAgent.manifest.input?.schema && !answersAlone
        ? asJSONSchemaObject(effectiveAgent.manifest.input.schema)
        : undefined,
      {
        ...(answersAlone
          ? {}
          : { editorDefaults: packageSettings.values, lockedFields: packageSettings.locked }),
        ...(replayed ? { replayed: replayed.input } : {}),
        continuation,
      },
    );

    const {
      input: parsedInput,
      uploadedFiles,
      pendingFiles,
      consumedFiles,
      givenBackFiles,
      leftOutFiles,
      modelIdOverride,
      generationConfigOverride,
      connectionOverrides,
      dependencyOverrides,
    } = inputResult;

    assertConnectionOverridesAllowed(
      effectiveAgent.manifest as unknown as Record<string, unknown>,
      connectionOverrides,
    );
    // A dependency opted into its working copy is the same act as
    // `version=draft` on the agent, one package down: the authority that
    // decides is the OVERRIDDEN package's, so ask it per entry — after the
    // effective manifest has said the key names a dependency at all.
    await assertDependencyDraftOverridesAllowed(
      c,
      dependencyOverrides,
      effectiveAgent.manifest as unknown as Record<string, unknown>,
    );

    // An explicit per-run `modelId` override must reference a real model
    // (system key or org-model UUID). Reject unknown/malformed values with a
    // clean 404 rather than letting them silently fall through to the org
    // default downstream (or crash the uuid cast — see loadModel).
    await assertExplicitModelExists(orgId, modelIdOverride);

    // Shared preflight: validate readiness. Threading the caller's
    // `connection_overrides` here is what makes the
    // MissingConnectionsModal retry actually work — readiness sees the
    // caller's pick and skips the must_choose error on >1 candidates.
    // One manifest memo for the whole trigger — readiness (preflight),
    // the connection-snapshot pass, and the spawn resolver inside
    // `prepareAndExecuteRun` all load the same integration manifests;
    // sharing the Map collapses those repeats into one SELECT + Zod
    // parse per integration. Request-scoped: dies with this launch.
    // `resolveRunPreflight` seeds it with the PINNED manifests before it
    // reads anything, so the advisory verdict and the kickoff's gates
    // judge the same versions.
    const manifestCache: IntegrationManifestCache = new Map();
    const launchOverrides = toLaunchOverrides(connectionOverrides, "run_override");

    const preflightWarnings = await resolveRunPreflight({
      agent: effectiveAgent,
      versionRef: versionRefOf(overrideVersionLabel),
      spaceId,
      orgId,
      actor,
      // Opt-in only: absent header ⇒ null ⇒ a 409 with no connect link.
      connectOffers: connectOfferPolicyFromRequest(c),
      launchSpaces: launchSpacesLookup(c, ["agents:run"], { version, dependencyOverrides }),
      launchOverrides,
      // Same overrides handed to `prepareAndExecuteRun` below, so the
      // preflight seeds the manifests the kickoff will freeze.
      dependencyOverrides: dependencyOverrides ?? null,
      manifestCache,
    });

    const runner = await resolveRunnerContext(c);
    const runWarnings = await prepareAndExecuteRun({
      runId,
      agent: effectiveAgent,
      orgId,
      actor,
      payerUserId: requestPayerUserId(c),
      // `parseRequestInput` collapses an effectively-empty input to
      // `undefined`; map that to NULL so an input-less run persists
      // `runs.input` as SQL NULL (one representation across all origins).
      input: parsedInput ?? null,
      // File metadata for prompt context — the file bytes were already
      // streamed into the run workspace during consume.
      files: uploadedFiles,
      // Staged uploads to materialize into durable `files` rows after
      // the run row exists (input already rewritten to `appfile://` ids).
      pendingFiles,
      // `appfile://` inputs to protect via `file_links` (chaining).
      consumedFileIds: consumedFiles?.map((file) => file.id),
      givenBackFileIds: givenBackFiles?.map((file) => file.id),
      leftOutFiles,
      modelIds: [...(modelIdOverride ? [modelIdOverride] : []), ...packageSettings.modelIds],
      generationConfig: packageSettings.generationConfig,
      generationConfigOverride: generationConfigOverride ?? null,
      runSize: packageSettings.runSize,
      overrideVersionLabel,
      dependencyOverrides: dependencyOverrides ?? null,
      spaceId,
      apiKeyId: c.get("apiKeyId") ?? undefined,
      launchOrigin: dispatchOrigin(c),
      continuation,
      launchedBy,
      // Empty for one that only answers calls: it is the application's to send again all the same.
      clientTools:
        application && (application.tools.length > 0 || openingEntries.length > 0)
          ? application.tools
          : undefined,
      openingEntries,
      launchOverrides,
      traceparent: runTraceparent(c),
      runnerName: runner.name,
      runnerKind: runner.kind,
      manifestCache,
    });
    // Pipeline launched — the run now owns its workspace teardown.
    launched = true;

    await recordAuditFromContext(c, {
      action: "run.triggered",
      resourceType: "run",
      resourceId: runId,
      after: {
        packageId: agent.id,
        versionLabel: overrideVersionLabel ?? null,
        origin: "platform",
      },
    });
    await recordFilesConsumed(c, runId, inputResult);

    // The bare created run resource — same DTO and serializer as
    // GET /runs/:id — so callers see the full launched state (resolved
    // `model_label` / `model_source` for org-default drift detection,
    // plus status, version_ref, agent_scope, …) without a follow-up
    // GET. The run row exists once `prepareAndExecuteRun` resolves.
    const run = await readRunInRequestSpace(c, runId);
    if (!run) {
      // The run row was inserted by `prepareAndExecuteRun` above and is
      // read back on the same scope, so a miss means it was deleted out
      // from under us (a concurrent teardown raced creation) — the
      // resource genuinely no longer exists. The answer must carry the full
      // `Run`; returning a partial body would lie to the typed client.
      // This is a server-side anomaly, so surface a 500 rather than a
      // half-resource. Effectively unreachable in normal operation.
      throw internalError();
    }
    const warnings: ResolutionFieldError[] = [...preflightWarnings, ...runWarnings];
    return { run, warnings };
  } catch (err) {
    // Roll back any input files streamed into the run workspace before
    // the run launched (size/MIME mismatch, failed preflight, …). Once
    // `prepareAndExecuteRun` resolves the run owns its own teardown, so a
    // post-launch failure (e.g. the read-back throwing) must NOT delete a
    // live run's workspace. Best-effort + idempotent.
    if (!launched) await deleteRunWorkspace(runId);
    throw err;
  }
}
