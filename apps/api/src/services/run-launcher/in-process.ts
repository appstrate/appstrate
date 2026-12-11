// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Runs an agent's loop in this process, with no container and no sidecar: the run of an agent
 * that declares no integration with a local source. For its caller it is the container path:
 * it returns the same {@link PlatformContainerResult}, mapped by the same code in
 * `execute-background.ts`, and its events, usage and terminal go through the same ingestion.
 *
 * The model reaches nothing of the host: no Pi built-in tool, no skill directory, no file it
 * could write. Its tools are its integrations' (in-process tool sources), `read_resource` over
 * the run's own documents (`run-loop/bundle-resources.ts`), and `output` when the agent
 * declares an output schema.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
  isDeadOAuthCredentialStatus,
} from "@appstrate/core/sidecar-types";
import { readDeclaredOutputSchema } from "@appstrate/afps-shared/output-schema";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import {
  PLATFORM_MODEL_TRANSPORT,
  PiRunner,
  RUN_LLM_PROXY_MOUNT,
  tokenRequestAuth,
  type PiRunnerOptions,
} from "@appstrate/runner-pi";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { createLargeResultStore, type LargeResultOwner } from "@appstrate/runner-pi/large-result";
import {
  READ_RESOURCE_TOOL,
  largeResultFinisher,
  readResourceToolFactory,
} from "@appstrate/runner-pi/read-resource-tool";
import { logger } from "../../lib/logger.ts";
import { actorFromIds } from "../../lib/actor.ts";
import { isBlockedEgressUrl } from "../../lib/egress-host-guard.ts";
import {
  forceRefreshOAuthModelProviderToken,
  resolveOAuthTokenForSidecar,
} from "../model-providers/token-resolver.ts";
import { ApiError } from "../../lib/errors.ts";
import type { OAuthToken } from "../model-providers/credentials.ts";
import { registerHostedRun } from "../run-tracker.ts";
import { startRunHeartbeat } from "../run-heartbeat.ts";
import { acquireRunSlot, runGateStats } from "../run-loop/run-gate.ts";
import { openInProcessEventSink } from "../run-loop/in-process-sink.ts";
import { openRunToolSources, type RunToolHost } from "../run-loop/tool-sources/index.ts";
import {
  createRunResourceResolver,
  describeRunResources,
  listRunInputFiles,
} from "../run-loop/bundle-resources.ts";
import { buildPlatformSystemPrompt } from "./prompt-builder.ts";
import { IN_PROCESS_PLATFORM_ORIGIN, inProcessRunTransport } from "./run-transport.ts";
import { LLM_FIRST_RESPONSE_TIMEOUT_MS, LLM_STREAM_IDLE_TIMEOUT_MS } from "../llm-proxy/helpers.ts";
import {
  LlmBaseUrlBlockedError,
  platformTimeoutBootGraceMs,
  type PlatformContainerResult,
} from "./pi.ts";
import { assertOauthRunNotAliased, resolveCredentialDelivery } from "./subscription-run-policy.ts";
import type { AppstrateRunPlan } from "./types.ts";

/**
 * Bytes of large tool results this process keeps: per run or chat, and for all of them. A
 * result past either bound is cut instead of kept (`spillTextIfOverBudget`).
 */
const LARGE_RESULT_MAX_BYTES_PER_OWNER = 64 * 1024 * 1024;
const LARGE_RESULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

const largeResults = createLargeResultStore({
  maxBytesPerOwner: LARGE_RESULT_MAX_BYTES_PER_OWNER,
  maxTotalBytes: LARGE_RESULT_MAX_TOTAL_BYTES,
});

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
  /** Grace added to `plan.timeout` before the safety net aborts the loop. */
  timeoutBootGraceMs?: number;
  deps?: InProcessRunDeps;
}

interface RunHostRow {
  packageId: string | null;
  versionRef: string;
  userId: string | null;
  endUserId: string | null;
  apiKeyId: string | null;
  runOrigin: RunToolHost["runOrigin"];
  resolvedConnections: RunToolHost["resolvedConnections"];
  resolvedIntegrationVersions: RunToolHost["resolvedIntegrationVersions"];
}

async function loadRunHost(input: InProcessRunInput): Promise<RunToolHost | null> {
  const [row] = (await db
    .select({
      packageId: runs.packageId,
      versionRef: runs.versionRef,
      userId: runs.userId,
      endUserId: runs.endUserId,
      apiKeyId: runs.apiKeyId,
      runOrigin: runs.runOrigin,
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
    })
    .from(runs)
    .where(and(eq(runs.id, input.runId), eq(runs.orgId, input.orgId)))) as RunHostRow[];
  if (!row?.packageId) return null;
  return {
    id: input.runId,
    orgId: input.orgId,
    spaceId: input.spaceId,
    packageId: row.packageId,
    versionRef: row.versionRef,
    userId: row.userId,
    endUserId: row.endUserId,
    apiKeyId: row.apiKeyId,
    // `null` once its user or end-user is deleted: its integrations then read no credential.
    actor: actorFromIds(row.userId, row.endUserId),
    runOrigin: row.runOrigin,
    resolvedConnections: row.resolvedConnections,
    resolvedIntegrationVersions: row.resolvedIntegrationVersions,
  };
}

/**
 * The model the loop calls, and how: the run llm-proxy for a key, re-entered in process; the
 * subscription directly, bounded as the sidecar bounds it. `fail` ends the loop with an error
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
    const resolveToken = deps.resolveOAuthToken ?? resolveOAuthTokenForSidecar;
    const refreshToken = deps.refreshOAuthToken ?? forceRefreshOAuthModelProviderToken;
    const { credentialId } = delivery;
    // Kept as the sidecar's token cache keeps it; a dead credential (the token endpoint's 410)
    // also ends the loop with the resolver's error, any other failure only fails the request.
    const auth = tokenRequestAuth({
      read: () => resolveToken(credentialId, input.orgId),
      refresh: () => refreshToken(credentialId, input.orgId),
      isDead: (error) => error instanceof ApiError && isDeadOAuthCredentialStatus(error.status),
      onDead: fail,
    });
    // Pi only needs a key to count the provider as configured: every request carries the
    // credential `auth` gives it, which shapes it too (an Anthropic subscription is recognised
    // by its token). The first is resolved on the first request, as the sidecar does.
    const binding = createPiOAuthModelBinding(
      {
        modelId: llmConfig.modelId,
        apiShape: llmConfig.apiShape,
        baseUrl: llmConfig.baseUrl,
        cost: llmConfig.cost ?? null,
        contextWindow: llmConfig.contextWindow ?? null,
        maxTokens: llmConfig.maxTokens ?? null,
        reasoning: llmConfig.reasoning ?? false,
        input: llmConfig.input ?? null,
        credentialId,
        accessToken: "subscription",
      },
      listed,
    );
    // The operator's bounds of this process's model streams (`LLM_PROXY_*_TIMEOUT_MS`), the
    // twins of the sidecar's own.
    const modelRequests: PiRunnerOptions["modelRequests"] = {
      fetch: transport.provider,
      auth,
      bounds: {
        firstResponseMs: LLM_FIRST_RESPONSE_TIMEOUT_MS,
        idleMs: LLM_STREAM_IDLE_TIMEOUT_MS,
      },
    };
    return { model: binding.model, apiKey: binding.runtimeApiKey, extensions: [], modelRequests };
  }
  // Every call is metered by the llm-proxy (`source = 'proxy'`), which serves the run's
  // pinned model whatever id the request names; the runner writes no row of its own.
  const binding = createPiProxyModelBinding({
    model: {
      ...listed,
      id: llmConfig.aliased ? llmConfig.aliasId : llmConfig.modelId,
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
    extensions: [binding.authExtension],
    modelRequests: { fetch: binding.dispatch },
  };
}

/** Required integrations of the run's root manifest. */
function requiredIntegrationIds(plan: AppstrateRunPlan): Set<string> {
  const manifest = plan.bundle.packages.get(plan.bundle.root)?.manifest ?? {};
  return new Set(
    parseManifestIntegrations(manifest)
      .filter((entry) => entry.required === true)
      .map((entry) => entry.id),
  );
}

/** The run's status now: a run queued at the gate may have been finalised meanwhile. */
async function readRunStatus(runId: string, orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  return row?.status ?? null;
}

export async function runAgentInProcess(
  input: InProcessRunInput,
): Promise<PlatformContainerResult> {
  const { runId, orgId, spaceId, plan } = input;
  const deps = input.deps ?? {};
  const stopped: PlatformContainerResult = { exitCode: 0, timedOut: false, stopRequested: true };

  // One controller for the loop: the run's own signal, the safety net, a required integration
  // that fails and a subscription token that cannot be resolved all end it.
  const loop = new AbortController();
  const forward = () => loop.abort(input.signal.reason);
  if (input.signal.aborted) return stopped;
  input.signal.addEventListener("abort", forward, { once: true });

  const unregister = registerHostedRun(runId);
  const owner: LargeResultOwner = { orgId, spaceId, kind: "run", id: runId };
  let slot: { release(): void } | undefined;
  let heartbeat: { stop(): void } | undefined;
  let sources: { close(): Promise<void> } | undefined;
  let safetyNet: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  // The error that ended the loop from inside: the run fails with it.
  let loopFailure: Error | undefined;
  const fail = (error: unknown) => {
    loopFailure ??= error instanceof Error ? error : new Error(getErrorMessage(error));
    loop.abort(loopFailure);
  };

  try {
    const stats = runGateStats();
    if (stats.active >= stats.max) logger.info("run queued at the run gate", { runId, ...stats });
    try {
      slot = await acquireRunSlot(runId, loop.signal);
    } catch (err) {
      if (loop.signal.aborted) return stopped;
      throw err;
    }
    // Whoever finalised the run while it waited (the watchdog of another replica, a cancel)
    // owns its terminal: the loop does not start.
    const status = await readRunStatus(runId, orgId);
    if (status !== "pending") {
      logger.info("run left pending while queued — its loop does not start", { runId, status });
      return stopped;
    }

    // A cancel landing between the read above and the flip keeps the run's terminal: nothing
    // of the loop opens (no sink, no tool source, no subscription refresh).
    if (!(await input.start()) || loop.signal.aborted) {
      logger.info("run stopped before its flip to running — its loop does not start", { runId });
      return stopped;
    }
    const opened = await openInProcessEventSink(runId);
    // The loop's own terminal closes the sink: the pump stops first, so a tick landing between
    // the two does not read the closed sink as a run finalised elsewhere.
    const sink = {
      ...opened,
      async finalize(result: TerminalRunResult) {
        heartbeat?.stop();
        await opened.finalize(result);
      },
    };
    heartbeat = startRunHeartbeat(runId);
    safetyNet = setTimeout(
      () => {
        timedOut = true;
        loop.abort(new Error(`Run timed out after ${plan.timeout}s`));
      },
      plan.timeout * 1000 + (input.timeoutBootGraceMs ?? platformTimeoutBootGraceMs()),
    );

    const specs = plan.integrations ?? [];
    const host = await loadRunHost(input);
    if (!host && specs.length > 0) {
      throw new Error(`Run ${runId} has no row its integrations could act for`);
    }
    const budget = largeResults.open(owner, {
      ...(plan.llmConfig.contextWindow != null
        ? { contextWindowTokens: plan.llmConfig.contextWindow }
        : {}),
      ...(plan.llmConfig.contextWindow != null && plan.llmConfig.maxTokens != null
        ? { reserveTokens: plan.llmConfig.maxTokens }
        : {}),
    });
    const required = requiredIntegrationIds(plan);
    const openedSources =
      host && specs.length > 0
        ? await openRunToolSources({
            host,
            specs,
            requiredIntegrationIds: required,
            signal: loop.signal,
            emit: sink.emit,
            connectDeadlineMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
            proxyUrl: input.plan.proxyUrl,
            finishResult: largeResultFinisher(budget),
            onRequiredFailure: (integrationId, error) =>
              fail(new RequiredIntegrationUnavailableError(integrationId, error)),
          })
        : null;
    sources = openedSources ?? undefined;
    if (loopFailure) throw loopFailure;

    const resources = { runId, bundle: plan.bundle, files: plan.files ?? [] };
    const systemPrompt = buildPlatformSystemPrompt(input.context, plan, {
      readTool: READ_RESOURCE_TOOL,
      uploads: listRunInputFiles(resources),
    });
    const bound = await bindModel(input, deps, fail);
    const outputSchema = readDeclaredOutputSchema(
      plan.bundle.packages.get(plan.bundle.root)?.manifest,
    );
    const options: PiRunnerOptions = {
      model: bound.model,
      apiKey: bound.apiKey,
      ...(plan.llmConfig.cost ? {} : { unpriced: true }),
      ...(plan.llmConfig.contextWindow == null ? { contextWindowAssumed: true as const } : {}),
      systemPrompt,
      noWorkspace: true,
      transport: PLATFORM_MODEL_TRANSPORT,
      extensionFactories: [
        ...(openedSources?.factories ?? []),
        readResourceToolFactory({
          description: describeRunResources(resources),
          resolve: createRunResourceResolver(resources, largeResults, owner),
        }),
        ...bound.extensions,
      ],
      modelRequests: bound.modelRequests,
      ...(outputSchema ? { outputSchema } : {}),
      ...(plan.generationConfig?.temperature != null
        ? { temperature: plan.generationConfig.temperature }
        : {}),
      ...(plan.generationConfig?.reasoning_level != null
        ? { thinkingLevel: plan.generationConfig.reasoning_level }
        : {}),
      modelRetry: getEnv().MODEL_RETRY_ENABLED,
      modelCompaction: getEnv().MODEL_COMPACTION_ENABLED,
      toolResultByteLimit: getEnv().TOOL_RESULT_BYTE_LIMIT,
    };
    const runner = deps.createRunner ? deps.createRunner(options) : new PiRunner(options);

    try {
      await runner.run({
        bundle: plan.bundle,
        context: { ...input.context, timeoutSeconds: plan.timeout },
        eventSink: sink,
        signal: loop.signal,
      });
    } catch (err) {
      // An aborted loop is not finalized by the runner: whoever aborted it names the terminal.
      if (!loop.signal.aborted) throw err;
    }
    if (input.signal.aborted) return stopped;
    if (loopFailure) throw loopFailure;
    if (timedOut) return { exitCode: 0, timedOut: true, stopRequested: false };
    return { exitCode: 0, timedOut: false, stopRequested: false };
  } finally {
    input.signal.removeEventListener("abort", forward);
    if (safetyNet) clearTimeout(safetyNet);
    heartbeat?.stop();
    // Ends what may still be open under the loop's signal (a tool call, a remote session).
    if (!loop.signal.aborted) loop.abort();
    await sources?.close().catch((err) => {
      logger.warn("in-process run: closing tool sources failed", {
        runId,
        error: getErrorMessage(err),
      });
    });
    slot?.release();
    largeResults.dispose(owner);
    unregister();
  }
}
