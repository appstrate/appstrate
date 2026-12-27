// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Runs an agent's loop in this process: every run. Its events, usage and terminal go through the
 * run's ingestion; `execute-background.ts` maps the {@link InProcessRunResult}.
 *
 * The model reaches nothing of the host: no Pi built-in tool, no skill directory, no file it
 * could write. Its tools are its integrations' (in-process tool sources), `read_resource` over
 * the run's own documents (`run-loop/bundle-resources.ts`), `publish_file`
 * (`run-loop/run-file-publisher.ts`) and `output` when the agent declares an output schema. A
 * run with a local integration gets a sandbox from the instance's sandbox backend
 * (`run-loop/sandbox-session.ts`), started with its tool sources and stopped when the loop ends,
 * whatever the ending: its local tools run there, and its workspace, when it has one, is reached
 * through the sandbox's gateway.
 */

import {
  agentSkills,
  bundleSkills,
  holdRunTreeScope,
  holdsTool,
  secondsLeft,
  specApiAccess,
  specTools,
  type HostedRunTreeScope,
} from "../run-tree.ts";
import { ASK_USER_TOOL, holdsAskUser } from "../run-question.ts";
import { readChildFile, readChildResultText } from "../run-tree-tools.ts";
import { watchRunTree, type RunTreeWatch } from "../run-tree-watch.ts";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { COMPLETED_RUN_STATUSES } from "@appstrate/db/run-status";
import { runs } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { REMOTE_INTEGRATION_CONNECT_DEADLINE_MS } from "@appstrate/core/sidecar-types";
import { asRecord } from "@appstrate/core/safe-json";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT } from "@appstrate/core/transcript";
import { readDeclaredOutputSchema } from "@appstrate/afps-shared/output-schema";
import { readToolIntegration } from "@appstrate/mcp-transport";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { RunLauncher } from "@appstrate/afps-runtime/bundle";
import {
  PLATFORM_MODEL_TRANSPORT,
  PiRunner,
  RUN_LLM_PROXY_MOUNT,
  placeRunFiles,
  type PiRunnerOptions,
  type RunInputFile,
  type WorkspacePort,
  piSessionId,
} from "@appstrate/runner-pi";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { largeResults, type LargeResultOwner } from "@appstrate/runner-pi/large-result";
import { finishPlatformResult } from "@appstrate/runner-pi/platform-result";
import {
  largeResultFinisher,
  largeResultStep,
  readResourceToolFactory,
} from "@appstrate/runner-pi/read-resource-tool";
import { bounded } from "../../lib/bounded.ts";
import { logger } from "../../lib/logger.ts";
import { actorFromIds } from "../../lib/actor.ts";
import { isBlockedEgressUrl } from "../../lib/egress-host-guard.ts";
import { subscriptionModelRequests } from "../model-providers/subscription-requests.ts";
import { refreshRunOAuthToken, resolveRunOAuthToken } from "../model-providers/token-resolver.ts";
import type { OAuthToken } from "../model-providers/credentials.ts";
import { registerHostedRun } from "../run-tracker.ts";
import { startRunHeartbeat } from "../run-heartbeat.ts";
import { acquireRunSeat, runGateStats, type RunSeat } from "../run-loop/run-gate.ts";
import { openInProcessEventSink } from "../run-loop/in-process-sink.ts";
import { orderedRunSink, type OrderedRunSink } from "./transcript-order.ts";
import { openTranscriptLive, type TranscriptLiveHost } from "../transcript-live.ts";
import { recordRunStep, type TranscriptStep } from "../state/transcript.ts";
import { readRunStatus } from "../state/runs.ts";
import {
  openRunToolSources,
  type RunToolHost,
  type RunToolSources,
} from "../run-loop/tool-sources/index.ts";
import { createRunResourceResolver, describeRunResources } from "../run-loop/bundle-resources.ts";
import { loadRunAttachments, runFileInput } from "../run-loop/run-attachments.ts";
import { buildPlatformPrompt, unavailableIntegrationsOf } from "./prompt-builder.ts";
import { readPlatformCeiling } from "../platform-ceiling.ts";
import { loadRunHistory } from "./run-history.ts";
import { IN_PROCESS_PLATFORM_ORIGIN, inProcessRunTransport } from "./run-transport.ts";
import { assertSandboxBackend, getSandboxBackend } from "../orchestrator/sandbox-backends.ts";
import {
  bundleManifestOf,
  deferredWorkspacePort,
  openSandboxSession,
  releaseSandbox,
  sandboxCallTimeoutMs,
  SandboxStoppedError,
  specsProvideWorkspace,
  type SandboxHealthWatch,
  type SandboxSession,
} from "../run-loop/sandbox-session.ts";
import { sharedSandbox, type SharedSandbox } from "../run-loop/shared-sandbox.ts";
import { downloadRunFileStream } from "../run-workspace-storage.ts";
import { runFilePublisher, type RunFilePublisher } from "../run-loop/run-file-publisher.ts";
import { PLATFORM_INTEGRATION_ID, providesWorkspace } from "@appstrate/core/integration";
import { assertOauthRunNotAliased, resolveCredentialDelivery } from "./subscription-run-policy.ts";
import type { AppstrateRunPlan } from "./types.ts";
import { isInlineShadowPackageId } from "../inline-shadow-package.ts";
import type { RunContinuation } from "../run-continuation.ts";
import type { RunSize } from "@appstrate/db/schema";

/**
 * Grace added to `plan.timeout` before the platform's safety net aborts a loop that did not end
 * by itself (the runner enforces `plan.timeout` from the moment its loop starts, boot excluded).
 * Derived from `RUN_BOOT_DEADLINE_SECONDS`: that is the platform's answer to "how long may
 * provisioning take", a sandbox's start included.
 */
function platformTimeoutBootGraceMs(): number {
  return getEnv().RUN_BOOT_DEADLINE_SECONDS * 1000;
}

/**
 * Thrown before the loop starts when the model's base URL targets a network range the platform's
 * egress guard refuses (loopback, private, link-local, internal names) and
 * `EGRESS_ALLOW_INTERNAL_HOSTS` does not list its host. The message lands in `runs.error`,
 * readable by run readers: an aliased model's host is never named, since the alias exists to
 * hide its backing.
 */
class LlmBaseUrlBlockedError extends Error {
  constructor(baseUrl: string, aliased: boolean) {
    const host = aliased ? null : (URL.parse(baseUrl)?.hostname ?? "(unparseable URL)");
    super(
      host
        ? `The model's base URL targets a blocked network range (host "${host}"). The ` +
            `platform reaches a private or local model endpoint only when ` +
            `EGRESS_ALLOW_INTERNAL_HOSTS lists its host. Add "${host}" to ` +
            `EGRESS_ALLOW_INTERNAL_HOSTS, or point the model at a public endpoint.`
        : `The model's base URL targets a blocked network range. The platform ` +
            `reaches a private or local model endpoint only when ` +
            `EGRESS_ALLOW_INTERNAL_HOSTS lists its host.`,
    );
    this.name = "LlmBaseUrlBlockedError";
  }
}

/** How a loop ended, for its caller to name the run's terminal. */
export interface InProcessRunResult {
  /** The platform ended the loop for want of time; `afterSeconds` is 0 when it never started. */
  timedOut: { afterSeconds: number } | null;
  /**
   * The caller's signal fired: the platform asked for this stop (cancel, watchdog, platform
   * stop), which then owns the run's terminal.
   */
  stopRequested: boolean;
}

/** The tool a sandbox's workspace file is read with: its integration's `read`, when selected. */
const SANDBOX_READ_TOOL = "read";

/** How long a finished loop waits for the events still queued to its sink. */
const SINK_DRAIN_BUDGET_MS = 10_000;

/** Resolves `null` once `signal` is aborted (at once when it already is). */
function abortedSignal(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

/** What a required integration that did not start fails its run with. */
function requiredFailure(integrationId: string, error: unknown): Error {
  return error instanceof SandboxStoppedError
    ? error
    : new RequiredIntegrationUnavailableError(integrationId, error);
}

/** A required integration that did not start: the run stops, naming it. */
class RequiredIntegrationUnavailableError extends Error {
  constructor(
    readonly integrationId: string,
    cause: unknown,
  ) {
    super(`Required integration '${integrationId}' failed to start: ${getErrorMessage(cause)}`);
    this.name = "RequiredIntegrationUnavailableError";
  }
}

/** What a test replaces; production leaves every field unset. */
export interface InProcessRunDeps {
  /** Builds the runner from its options (a test swaps the model for a scripted one). */
  createRunner?: (options: PiRunnerOptions) => PiRunner;
  /** The subscription token of an OAuth model's credential, refreshed when near its expiry. */
  resolveOAuthToken?: (credentialId: string, orgId: string) => Promise<OAuthToken>;
  /** A new token for that credential, after the provider refused the last one. */
  refreshOAuthToken?: (credentialId: string, orgId: string) => Promise<OAuthToken>;
  /** How the run's sandbox is checked alive (`openSandboxSession`'s default otherwise). */
  sandboxHealth?: Partial<SandboxHealthWatch>;
  /** How long a workspace request answered `workspace_busy` is resent (`openSandboxSession`'s default otherwise). */
  workspaceBusyRetryMs?: number;
  /** The loop's heartbeat pump (`startRunHeartbeat` otherwise). */
  startHeartbeat?: (runId: string) => { stop(): void };
}

interface InProcessRunInput {
  runId: string;
  orgId: string;
  spaceId: string;
  context: ExecutionContext;
  plan: AppstrateRunPlan;
  /** The run's signal (`trackRun`): aborted by cancel and the stall watchdog. */
  signal: AbortSignal;
  /**
   * Flips the run to `running` and announces it; called once the run holds a slot. False when
   * the flip wrote nothing (the run was finalised meanwhile): the loop does not start.
   */
  start: () => Promise<boolean>;
  /** Handed to its children (`HostedRunTreeScope`), as is `launchChild`. */
  payerUserId: string | null;
  launchChild: HostedRunTreeScope["launchChild"];
  /** Grace added to `plan.timeout` before the safety net aborts the loop. */
  timeoutBootGraceMs?: number;
  /** A child run's (`childDeadline`): its loop ends by then, its time in the queue included. */
  deadlineAt?: number;
  /** The sandbox the run was launched to share, for its local integrations and its children. */
  sharedSandbox?: SharedSandbox;
  /** The launch's `warning` steps: stored right after the message that launches the run. */
  launchSteps?: readonly TranscriptStep[];
  /** The conversation the run continues: the turns its loop starts from. */
  continuation?: RunContinuation;
  deps?: InProcessRunDeps;
}

interface RunHostRow {
  startedAt: Date;
  packageId: string | null;
  versionRef: string;
  userId: string | null;
  endUserId: string | null;
  ofAssistant: boolean;
  apiKeyId: string | null;
  runOrigin: RunToolHost["runOrigin"];
  runSize: RunSize | null;
  rootRunId: string | null;
  originChatSessionId: string | null;
  resolvedConnections: RunToolHost["resolvedConnections"];
  resolvedIntegrationVersions: RunToolHost["resolvedIntegrationVersions"];
  platformCeiling: unknown;
}

/** `host`: what the run's integrations act for, null without a package. */
async function loadRunHost(input: InProcessRunInput): Promise<{
  host: RunToolHost | null;
  startedAt: Date | undefined;
  runSize: RunSize | null;
  launchedBy: RunLauncher | undefined;
}> {
  const [row] = (await db
    .select({
      startedAt: runs.startedAt,
      packageId: runs.packageId,
      versionRef: runs.versionRef,
      userId: runs.userId,
      endUserId: runs.endUserId,
      ofAssistant: runs.ofAssistant,
      apiKeyId: runs.apiKeyId,
      runOrigin: runs.runOrigin,
      runSize: runs.runSize,
      rootRunId: runs.rootRunId,
      originChatSessionId: runs.originChatSessionId,
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
      platformCeiling: runs.platformCeiling,
    })
    .from(runs)
    .where(and(eq(runs.id, input.runId), eq(runs.orgId, input.orgId)))) as RunHostRow[];
  const runSize = row?.runSize ?? null;
  const launchedBy = row?.rootRunId ? "run" : row?.originChatSessionId ? "conversation" : undefined;
  if (!row?.packageId) return { host: null, startedAt: row?.startedAt, runSize, launchedBy };
  const host: RunToolHost = {
    id: input.runId,
    orgId: input.orgId,
    spaceId: input.spaceId,
    packageId: row.packageId,
    versionRef: row.versionRef,
    userId: row.userId,
    endUserId: row.endUserId,
    ofAssistant: row.ofAssistant,
    apiKeyId: row.apiKeyId,
    // `null` once its user or end-user is deleted: its integrations then read no credential.
    actor: actorFromIds(row.userId, row.endUserId),
    runOrigin: row.runOrigin,
    resolvedConnections: row.resolvedConnections,
    resolvedIntegrationVersions: row.resolvedIntegrationVersions,
    platformCeiling: readPlatformCeiling(row.platformCeiling),
  };
  return { host, startedAt: row.startedAt, runSize, launchedBy };
}

/**
 * The model the loop calls, and how: the run llm-proxy for a key, re-entered in process; the
 * subscription directly, under the llm-proxy's stream bounds. `fail` ends the loop with an error
 * the binding met on a model request.
 */
async function bindModel(
  input: InProcessRunInput,
  deps: InProcessRunDeps,
  fail: (error: unknown) => void,
) {
  const { llmConfig } = input.plan;
  const delivery = resolveCredentialDelivery(llmConfig);
  assertOauthRunNotAliased({
    isOauthCredential: delivery.route === "sidecar",
    aliased: !!llmConfig.aliased,
    providerId: llmConfig.providerId,
  });
  if (isBlockedEgressUrl(llmConfig.baseUrl)) {
    throw new LlmBaseUrlBlockedError(llmConfig.baseUrl, !!llmConfig.aliased);
  }
  const listed = { pi_provider: llmConfig.piProvider, pi_dialect: llmConfig.dialect };
  const transport = inProcessRunTransport();
  if (delivery.route === "sidecar") {
    // The token is held in this loop's memory (Pi's in-memory provider config and this
    // closure) and is never handed to a tool. Its usage is the runner's own row, written once
    // at finalize (`inference_route = 'sidecar'`).
    // The run's own door: its pin, its organization and its payer are checked at each read.
    const resolveToken =
      deps.resolveOAuthToken ?? ((id: string) => resolveRunOAuthToken(input.runId, id));
    const refreshToken =
      deps.refreshOAuthToken ?? ((id: string) => refreshRunOAuthToken(input.runId, id));
    const { credentialId } = delivery;
    // A token this run can never have ends the loop with the door's error.
    const modelRequests = subscriptionModelRequests(
      { orgId: input.orgId, credentialId },
      llmConfig.modelId,
      {
        read: () => resolveToken(credentialId, input.orgId),
        refresh: () => refreshToken(credentialId, input.orgId),
        onDead: fail,
      },
    );
    // Pi only needs a key to count the provider as configured: every request carries the
    // credential `modelRequests` gives it, which shapes it too (an Anthropic subscription is
    // recognised by its token). The first is resolved on the first request.
    const binding = createPiOAuthModelBinding(
      { ...llmConfig, accessToken: "subscription" },
      listed,
    );
    return { model: binding.model, apiKey: binding.runtimeApiKey, extensions: [], modelRequests };
  }
  // Every call is metered by the llm-proxy (`source = 'proxy'`), which serves the run's
  // pinned model whatever id the request names; the runner writes no row of its own.
  const binding = createPiProxyModelBinding({
    model: {
      ...listed,
      id: publicModelName(llmConfig),
      modelId: llmConfig.modelId,
      apiShape: llmConfig.apiShape,
      ...(llmConfig.generation ? { generation: llmConfig.generation } : {}),
      input: llmConfig.input ?? null,
      contextWindow: llmConfig.contextWindow ?? null,
      maxTokens: llmConfig.maxTokens ?? null,
      reasoning: llmConfig.reasoning ?? null,
      cost: llmConfig.cost ?? null,
    },
    origin: IN_PROCESS_PLATFORM_ORIGIN,
    mintBearer: () => input.plan.runToken,
    mount: RUN_LLM_PROXY_MOUNT,
    dispatch: transport.platform,
  });
  if (!binding) {
    throw new Error(`The run llm-proxy serves no '${llmConfig.apiShape}' model`);
  }
  return {
    model: binding.model,
    apiKey: binding.runtimeApiKey,
    extensions: binding.authExtension ? [binding.authExtension] : [],
    modelRequests: { fetch: binding.dispatch },
  };
}

/** The name a run's readers know its model by: an alias never shows its backing. */
function publicModelName(llmConfig: AppstrateRunPlan["llmConfig"]): string {
  return llmConfig.aliased ? llmConfig.aliasId : llmConfig.modelId;
}

function rootManifest({ bundle }: AppstrateRunPlan): Record<string, unknown> {
  return asRecord(bundle.packages.get(bundle.root)?.manifest);
}

/** Required integrations of the run's root manifest. */
function requiredIntegrationIds(plan: AppstrateRunPlan): Set<string> {
  return new Set(
    parseManifestIntegrations(rootManifest(plan))
      .filter((entry) => entry.required === true)
      .map((entry) => entry.id),
  );
}

/** What a sharer has at the root of its own workspace goes here in another's. */
const sharedPlacementRoot = (runId: string): string => `.runs/${runId}/`;

/** The run's input files, opened from the run's storage when they are placed. */
function runInputFiles(runId: string, plan: AppstrateRunPlan): RunInputFile[] {
  return (plan.files ?? []).map((file) => ({
    workspaceName: file.workspaceName,
    open: async () => {
      const stream = await downloadRunFileStream(runId, file.workspaceName);
      if (!stream) throw new Error(`Input file ${file.workspaceName} is missing from storage`);
      return stream;
    },
  }));
}

export async function runAgentInProcess(input: InProcessRunInput): Promise<InProcessRunResult> {
  const { runId, orgId, spaceId, deadlineAt } = input;
  const deps = input.deps ?? {};
  const stopped: InProcessRunResult = { timedOut: null, stopRequested: true };
  const bootGraceMs = input.timeoutBootGraceMs ?? platformTimeoutBootGraceMs();

  // One controller for the loop: the run's own signal, the safety net, a required integration
  // that fails and a subscription token that cannot be resolved all end it.
  const loop = new AbortController();
  const forward = () => loop.abort(input.signal.reason);
  if (input.signal.aborted) return stopped;
  input.signal.addEventListener("abort", forward, { once: true });

  const unregister = registerHostedRun(runId);
  const owner: LargeResultOwner = { orgId, spaceId, kind: "run", id: runId };
  let seat: RunSeat | undefined;
  let heartbeat: { stop(): void } | undefined;
  let sources: Pick<RunToolSources, "required" | "close"> | undefined;
  // The run's sandbox while it starts or runs, its own or a shared one: released before the run.
  let sandbox: { opening: Promise<SandboxSession>; release: () => Promise<void> } | undefined;
  // Its own sandbox, as the runs it launches share it.
  let owned: SharedSandbox | undefined;
  // The run's sandbox once it has opened: a sandbox still starting has served no call.
  let openedSandbox: SandboxSession | undefined;
  let publisher: RunFilePublisher | undefined;
  let safetyNet: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let releaseTreeScope: (() => void) | undefined;
  let children: RunTreeWatch | undefined;
  let live: TranscriptLiveHost | undefined;
  let ordered: OrderedRunSink | undefined;
  let timedOut: InProcessRunResult["timedOut"] = null;
  const expire = (afterSeconds: number) => {
    timedOut ??= { afterSeconds };
    loop.abort(new Error(`Run timed out after ${afterSeconds}s`));
  };
  // The error that ended the loop from inside: the run fails with it.
  let loopFailure: Error | undefined;
  const fail = (error: unknown) => {
    loopFailure ??= error instanceof Error ? error : new Error(getErrorMessage(error));
    loop.abort(loopFailure);
  };

  /** How a loop that opened ends: stopped by its caller, failed, or run to its end or its timeout. */
  const ended = (): InProcessRunResult => {
    if (input.signal.aborted) return stopped;
    if (loopFailure) throw loopFailure;
    return { timedOut, stopRequested: false };
  };

  try {
    if (deadlineAt !== undefined) deadline = setTimeout(() => expire(0), deadlineAt - Date.now());
    const stats = runGateStats();
    if (stats.active >= stats.max) logger.info("run queued at the run gate", { runId, ...stats });
    try {
      seat = await acquireRunSeat(runId, loop.signal);
    } catch (err) {
      if (loop.signal.aborted) return ended();
      throw err;
    }
    // Whoever finalised the run while it waited (the watchdog of another replica, a cancel)
    // owns its terminal: the loop does not start.
    const status = await readRunStatus({ orgId }, runId);
    if (status !== "pending") {
      logger.info("run left pending while queued — its loop does not start", { runId, status });
      return stopped;
    }
    const timeout = secondsLeft(input.plan.timeout, deadlineAt);
    if (timeout === 0) {
      expire(0);
      return ended();
    }
    const plan = { ...input.plan, timeout };
    if (deadlineAt !== undefined) {
      clearTimeout(deadline);
      deadline = setTimeout(() => expire(timeout), deadlineAt - Date.now());
    }

    // A cancel landing between the read above and the flip keeps the run's terminal: nothing
    // of the loop opens (no sink, no tool source, no subscription refresh).
    if (!(await input.start())) {
      logger.info("run stopped before its flip to running — its loop does not start", { runId });
      return stopped;
    }
    if (loop.signal.aborted) return ended();
    // The run's start, which its `runtime_ready` step counts from.
    const launchedAt = Date.now();
    children = watchRunTree({ id: runId, orgId }, seat);
    live = await openTranscriptLive({ runId }, runId);
    const opened = orderedRunSink(await openInProcessEventSink(runId), runId, {
      ...(input.launchSteps ? { launchSteps: input.launchSteps } : {}),
      live,
    });
    ordered = opened;
    // What `outputs/` holds is published first, its `file_published` steps ahead of the
    // terminal; the pump beats through it, however long it takes. The calls the sandbox's
    // sidecar journaled are drained next, still before the terminal: the platform takes them
    // only from a `running` run. The loop's own terminal then closes the sink: the pump stops
    // just before, so a tick landing between the two does not read the closed sink as a run
    // finalised elsewhere.
    const sink = {
      ...opened,
      async finalize(result: TerminalRunResult) {
        try {
          // One order, whatever the runner's result: an abort (a stop, the timeout, a required
          // failure raised mid-loop) wins and its own path names the terminal; then a required
          // source that did not become ready; then the runner's result. The abort is looked at
          // after each wait, the last time right before the terminal is written.
          if (COMPLETED_RUN_STATUSES.has(result.status) && sources) {
            const unready = await Promise.race([sources.required, abortedSignal(loop.signal)]);
            if (unready && !loop.signal.aborted) {
              // The run then ends as one a required source's failure aborts mid-loop: nothing is
              // finalized here, and the failure thrown below is the run's whole outcome.
              loopFailure ??= requiredFailure(unready.integrationId, unready.error);
              return;
            }
          }
          if (loop.signal.aborted) return;
          // Ends the runs sharing its sandbox: none lives after a success, but for a racing launch.
          await owned?.end();
          if (loop.signal.aborted) return;
          const artifacts = publisher?.sweep
            ? await publisher.sweep(async (step) => {
                await opened.handle(transcriptEntryEvent(runId, step));
              })
            : null;
          // Bounded, and it never rejects: a failed drain does not hold the terminal back.
          await openedSandbox?.flushCalls();
          if (loop.signal.aborted) return;
          heartbeat?.stop();
          await opened.finalize(artifacts ? { ...result, artifacts } : result);
        } finally {
          heartbeat?.stop();
        }
      },
    };
    heartbeat = (deps.startHeartbeat ?? startRunHeartbeat)(runId);
    safetyNet = setTimeout(() => expire(plan.timeout), plan.timeout * 1000 + bootGraceMs);

    const specs = plan.integrations ?? [];
    // Before anything starts for the run: one whose conversation is gone fails here.
    const [{ host, startedAt, runSize, launchedBy }, conversation] = await Promise.all([
      loadRunHost(input),
      input.continuation && loadRunHistory({ orgId }, runId, input.continuation, plan.llmConfig),
    ]);
    if (!host && specs.length > 0) {
      throw new Error(`Run ${runId} has no row its integrations could act for`);
    }
    const budget = largeResults.open(owner);
    const required = requiredIntegrationIds(plan);
    // One the launch dropped has no spec, so no tool source to fail: judged here, for every launch.
    const lost = unavailableIntegrationsOf(plan.droppedIntegrations ?? []).find(({ id }) =>
      required.has(id),
    );
    if (lost) throw requiredFailure(lost.id, lost.reason);
    const locals = specs.filter((spec) => spec.sourceKind === "local");
    // An invariant of the launch's verdict (`sandboxMissingFor`, `run-pipeline.ts`): a run
    // carrying a local integration was refused there on an instance with no sandbox backend.
    if (locals.length > 0) assertSandboxBackend();
    const backend = locals.length > 0 ? getSandboxBackend() : null;
    const offered = input.sharedSandbox;
    const shared = locals.length > 0 ? offered : undefined;
    const placementRoot = shared ? sharedPlacementRoot(runId) : "";
    if (locals.length > 0 && !shared) {
      owned = sharedSandbox({
        runId,
        specs: locals,
        integrationVersions: host?.resolvedIntegrationVersions ?? {},
        runSize,
        resources: plan.resources,
      });
    }
    const sharedWithChildren = owned ?? offered;
    const tools = specTools(specs);
    releaseTreeScope = holdRunTreeScope(runId, {
      launchedAt,
      deadlineAt: launchedAt + plan.timeout * 1000,
      payerUserId: input.payerUserId,
      skills: bundleSkills(plan.bundle),
      agentSkills: agentSkills(plan.bundle),
      tools,
      apiAccess: specApiAccess(specs),
      configuration: asRecord(rootManifest(plan).integrations_configuration),
      seat,
      children,
      launchChild: input.launchChild,
      ...(sharedWithChildren ? { sandbox: sharedWithChildren } : {}),
    });
    const workspace: WorkspacePort | null =
      backend && specsProvideWorkspace(plan.bundle, locals)
        ? deferredWorkspacePort(
            () => sandbox?.opening ?? Promise.reject(new Error("The run's sandbox did not start")),
          )
        : null;
    const sharing = shared
      ? { as: "sharer" as const, published: shared.published }
      : owned && { as: "owner" as const, published: owned.published };
    publisher = runFilePublisher({ id: runId, orgId, spaceId }, loop.signal, workspace, sharing);
    // Bound first: how a tool's result reaches the model depends on what the model reads.
    const bound = await bindModel(input, deps, fail);
    const fileInput = runFileInput({
      runId,
      model: bound.model,
      hasWorkspace: workspace !== null,
    });
    const kept = workspace ? { workspace: { port: workspace, root: placementRoot } } : {};
    const link = largeResultStep(budget, kept);
    const sourcesStart = Date.now();
    const openedSources =
      host && specs.length > 0
        ? await openRunToolSources({
            host,
            specs,
            requiredIntegrationIds: required,
            signal: loop.signal,
            emit: sink.emit,
            connectDeadlineMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
            ...(plan.servedWithoutConnection
              ? { servedWithoutConnection: plan.servedWithoutConnection }
              : {}),
            finishResult: largeResultFinisher(budget, kept),
            finishAppstrateResult: (result, call) =>
              finishPlatformResult(result, call, {
                link,
                linksFiles: workspace ? "all" : "text",
                images: fileInput.delivery.image,
                pdfInput: fileInput.pdfInput,
              }),
            // A sandbox lost mid-run fails the run with its own error; anything else, as an
            // integration that did not start.
            // A source ended by the loop's own abort (a stop, the timeout) did not fail.
            onRequiredFailure: (integrationId, error) => {
              if (!loop.signal.aborted) fail(requiredFailure(integrationId, error));
            },
            workspace,
            ...(backend
              ? {
                  startSandbox: (localSpecs) => {
                    const starting = shared
                      ? shared.attach({
                          runToken: plan.runToken,
                          callTimeoutMs: sandboxCallTimeoutMs(plan.timeout, bootGraceMs),
                          signal: loop.signal,
                        })
                      : openSandboxSession({
                          runId,
                          plan,
                          specs: localSpecs,
                          signal: loop.signal,
                          backend,
                          connectDeadlineMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
                          bootGraceMs,
                          ...(deps.sandboxHealth ? { health: deps.sandboxHealth } : {}),
                          ...(deps.workspaceBusyRetryMs !== undefined
                            ? { workspaceBusyRetryMs: deps.workspaceBusyRetryMs }
                            : {}),
                        });
                    const opening = starting.then(async (session) => {
                      if (!workspace || !session.workspace) return session;
                      // The skills and input files, where scripts and the sandbox's tools find
                      // them, before anything of the run reaches the sandbox.
                      try {
                        await placeRunFiles(
                          session.workspace,
                          {
                            bundle: plan.bundle,
                            inputs: runInputFiles(runId, plan),
                            root: placementRoot,
                          },
                          loop.signal,
                        );
                      } catch (err) {
                        await session.stop();
                        throw err;
                      }
                      return session;
                    });
                    owned?.open(opening, loop.signal);
                    sandbox = {
                      opening,
                      release: shared
                        ? () =>
                            opening.then(
                              (session) => session.stop(),
                              () => {},
                            )
                        : () => releaseSandbox(opening, backend, runId),
                    };
                    void opening.then(
                      (session) => {
                        openedSandbox = session;
                      },
                      () => {},
                    );
                    return opening;
                  },
                  sandboxReadinessMs: bootGraceMs,
                }
              : {}),
          })
        : null;
    const sourcesMs = Date.now() - sourcesStart;
    sources = openedSources ?? undefined;
    // Stopped while its tool sources opened: no prompt is built.
    if (loop.signal.aborted) return ended();

    // The sandbox's read tool the agent selected, when its integration gives the run a workspace.
    const readToolName = workspace
      ? (openedSources?.announced.find(
          ({ integrationId, definition }) =>
            providesWorkspace(bundleManifestOf(plan.bundle, integrationId)) &&
            readToolIntegration(definition.descriptor)?.tool === SANDBOX_READ_TOOL,
        )?.definition.descriptor.name ?? null)
      : null;
    const launchesRuns = holdsTool(tools, PLATFORM_INTEGRATION_ID, "start_run");
    const asksQuestions = holdsAskUser(tools);
    const resources = {
      runId,
      bundle: plan.bundle,
      ...(workspace ? {} : { files: plan.files ?? [] }),
      ...(launchesRuns
        ? {
            readChildResult: (childId: string) => readChildResultText(orgId, runId, childId),
            readChildFile: (fileId: string, signal?: AbortSignal) =>
              readChildFile(orgId, runId, fileId, signal),
          }
        : {}),
    };
    const { systemPrompt, taskParts, agentPrompt } = buildPlatformPrompt(input.context, plan, {
      ...(startedAt ? { launchedAt: startedAt } : {}),
      sharedRoot: placementRoot,
      ...(launchedBy ? { launchedBy } : {}),
      launchesRuns,
      asksQuestions,
      ...(openedSources?.appstrateManual ? { appstrateManual: openedSources.appstrateManual } : {}),
      ...(conversation
        ? {
            continues: {
              ...conversation.continues,
              promptIsRequest: isInlineShadowPackageId(host?.packageId ?? null),
            },
          }
        : {}),
    });
    const attached = await loadRunAttachments({
      runId,
      files: plan.files ?? [],
      history: conversation?.history,
      input: fileInput,
      signal: loop.signal,
    }).catch((err) => {
      if (loop.signal.aborted) return null;
      throw err;
    });
    if (!attached) return ended();
    const outputSchema = readDeclaredOutputSchema(rootManifest(plan));
    const options: PiRunnerOptions = {
      model: bound.model,
      modelName: publicModelName(plan.llmConfig),
      apiKey: bound.apiKey,
      ...(plan.llmConfig.cost ? {} : { unpriced: true }),
      ...(plan.llmConfig.contextWindow == null ? { contextWindowAssumed: true as const } : {}),
      systemPrompt,
      task: taskParts,
      ...attached,
      agentPrompt,
      sessionId: piSessionId(orgId, input.continuation?.conversationId ?? runId),
      ...(workspace ? { workspace: { port: workspace, readToolName } } : { noWorkspace: true }),
      fileUploader: publisher.uploader,
      ...(launchesRuns ? { childRuns: children } : {}),
      ...(plan.clientTools ? { clientTools: plan.clientTools } : {}),
      ...(asksQuestions ? { question: ASK_USER_TOOL } : {}),
      transport: PLATFORM_MODEL_TRANSPORT,
      extensionFactories: [
        ...(openedSources?.factories ?? []),
        readResourceToolFactory({
          description: describeRunResources(resources),
          resolve: createRunResourceResolver(resources, largeResults, owner),
          toolBudget: budget.tokenBudget,
          hasWorkspace: workspace !== null,
        }),
        ...bound.extensions,
      ],
      toolBudget: budget.tokenBudget,
      modelRequests: bound.modelRequests,
      launch: { startedAt: launchedAt, phases: { tool_sources_ms: sourcesMs } },
      ...(outputSchema ? { outputSchema } : {}),
      ...(plan.generationConfig?.temperature != null
        ? { temperature: plan.generationConfig.temperature }
        : {}),
      ...(plan.generationConfig?.reasoning_level != null
        ? { thinkingLevel: plan.generationConfig.reasoning_level }
        : {}),
      modelRetry: getEnv().MODEL_RETRY_ENABLED,
      modelCompaction: getEnv().MODEL_COMPACTION_ENABLED,
      ...(plan.maxModelCalls !== undefined ? { maxModelCalls: plan.maxModelCalls } : {}),
      ...(plan.onDeadline ? { onDeadline: plan.onDeadline } : {}),
      onFilesWithheld: (withheld) =>
        logger.warn("run withheld files after a provider refusal", {
          runId,
          orgId,
          api: bound.model.api,
          withheld,
        }),
      // What the model reads is stored whole: a later turn starts from it.
      toolResultByteLimit: TRANSCRIPT_ENTRY_BYTE_LIMIT,
      onDelta: live.delta,
    };
    const runner = deps.createRunner ? deps.createRunner(options) : new PiRunner(options);
    // The runner ends its loop by then itself, with the usage and the cause it alone knows.
    const timeoutSeconds = secondsLeft(plan.timeout, deadlineAt);
    if (timeoutSeconds === 0) {
      expire(plan.timeout);
      return ended();
    }
    clearTimeout(deadline);

    try {
      await runner.run({
        bundle: plan.bundle,
        context: { ...input.context, timeoutSeconds },
        eventSink: sink,
        signal: loop.signal,
      });
    } catch (err) {
      // An aborted loop is not finalized by the runner: whoever aborted it names the terminal.
      if (!loop.signal.aborted) throw err;
    }
    return ended();
  } finally {
    input.signal.removeEventListener("abort", forward);
    // Aborted now, with the loop that owns their sandbox: none of them reads its stop as a failure.
    const sharersEnded = owned?.end();
    // A run that never recorded its launch message still keeps its launch's warnings.
    if (ordered) {
      await ordered.flushHeld();
      // Still queued when a cancel lands (the last assistant text, the output step): stored
      // before the run's release, which is what lets the cancel's finalize close the sink.
      await bounded(ordered.drain(), SINK_DRAIN_BUDGET_MS);
    } else for (const step of input.launchSteps ?? []) await recordRunStep({ orgId }, runId, step);
    await live?.close().catch((err) => {
      logger.warn("in-process run: closing its live transcript failed", {
        runId,
        error: getErrorMessage(err),
      });
    });
    clearTimeout(safetyNet);
    clearTimeout(deadline);
    heartbeat?.stop();
    // Ends what may still be open under the loop's signal (a tool call, a remote session).
    if (!loop.signal.aborted) loop.abort();
    await sources?.close().catch((err) => {
      logger.warn("in-process run: closing tool sources failed", {
        runId,
        error: getErrorMessage(err),
      });
    });
    // The sandbox goes before the run's release: a stop waiting on the release finds it gone.
    // Its stop drains the call journal once more: delivered for a run still `running` (a failed
    // or timed-out loop gets its terminal after this block), refused past a terminal something
    // else wrote first (a cancel, the watchdog, the platform stopping).
    await sharersEnded;
    await sandbox?.release();
    seat?.release();
    largeResults.dispose(owner);
    children?.close();
    releaseTreeScope?.();
    unregister();
  }
}
