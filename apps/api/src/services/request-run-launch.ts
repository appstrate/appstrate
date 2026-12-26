// SPDX-License-Identifier: Apache-2.0

/** The launch of a run by an HTTP request, whatever the wire format of its route. */

import type { Context } from "hono";
import type { RunLauncher } from "@appstrate/afps-runtime/bundle";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import type { QuestionReply } from "@appstrate/core/question";
import { currentTraceparent, telemetryTrustsIncomingTrace } from "@appstrate/core/telemetry";
import { db } from "@appstrate/db/client";
import type { AppEnv, LoadedPackage } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { connectOfferPolicyFromRequest } from "../lib/connect-offer-policy.ts";
import { internalError, invalidRequest } from "../lib/errors.ts";
import { dispatchOrigin } from "../lib/internal-dispatch.ts";
import { launchSpacesLookup } from "../lib/launch-spaces.ts";
import {
  assertDependencyDraftOverridesAllowed,
  assertDraftSelectorAllowed,
  assertLaunchDependenciesAccessible,
} from "../lib/package-access.ts";
import { callerPermissions, callerSpaceGrant } from "../lib/permissions.ts";
import { continuesRun, type runVisibilityFilter } from "../lib/run-visibility.ts";
import { resolveRunnerContext } from "../lib/runner-context.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { resolveAgentRunManifest, resolveAgentRunVersion } from "./agent-version-resolver.ts";
import { continuedManifest, keptOptions, type AskedRun } from "./asked-run.ts";
import { recordAuditsFromContext } from "./audit.ts";
import { assertAwaits } from "./run-answer.ts";
import { openingResults, type ClientToolResult } from "./client-tool-results.ts";
import { requestInputCaller, resolveReplayedRun } from "./input-parser.ts";
import { requestPayerUserId } from "./model-providers/credential-chain.ts";
import { assertExplicitModelExists } from "./org-models.ts";
import { requestLaunchedFrom, type LaunchedFrom } from "./platform-ceiling.ts";
import {
  previousContextUnavailable,
  resolveRunContinuation,
  type RunContinuation,
  type SavedAgentLaunch,
} from "./run-continuation.ts";
import {
  inlineDefinition,
  launchRun,
  presentOrUndefined,
  savedAgentDefinition,
  type LaunchOptions,
  type RunDefinition,
} from "./run-launch.ts";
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

/** Read back a launch, replay or cancellation in the space that authorized it. */
export function readRunInRequestSpace(
  c: Context<AppEnv>,
  id: string,
  visibility?: ReturnType<typeof runVisibilityFilter>,
) {
  return getRunFull(c.get("orgId"), [callerSpaceGrant(c)], id, getActor(c), visibility);
}

/** What the launch routes' bodies share, each checked by its route's own `.strict()` schema. */
interface RunRequestBody {
  input?: Record<string, unknown> | undefined;
  /** Nullable on the inline surface only (`null` == "no override"). */
  modelId?: string | null | undefined;
  generation?: ModelGenerationSettings | undefined;
  connection_overrides?: ConnectionOverrides | undefined;
  dependency_overrides?: Record<string, string> | undefined;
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
  /** The reply it gives the run it continues, whose options `body` then restates. */
  answer?: QuestionReply;
}

/** Who the request continues a run as. */
export const continuesAs = (c: Context<AppEnv>) => ({
  actor: getActor(c),
  runId: dispatchOrigin(c)?.runId ?? null,
});

/** The conversation the request's launch joins, of `saved` or, without it, of an inline run. */
export async function requestedContinuation(
  c: Context<AppEnv>,
  previousRunId: string | undefined,
  { saved, replays }: { saved?: SavedAgentLaunch; replays?: string | undefined } = {},
): Promise<RunContinuation | undefined> {
  if (previousRunId === undefined) return undefined;
  const permissions = callerPermissions(c);
  const by = continuesAs(c);
  return resolveRunContinuation(getSpaceScope(c), {
    saved,
    previousRunId,
    mayContinue: (run) => continuesRun(permissions, by.actor, run),
    by,
    replays,
  });
}

/** Launch a saved agent for the request's caller; resolves to the created run and its warnings. */
export async function launchAgentRun(c: Context<AppEnv>, launch: AgentRunLaunch) {
  const { agent, version, body, inputFor, launchedBy, application, answer } = launch;

  if (body.previous_response_id !== undefined && body.rerun_from !== undefined) {
    throw invalidRequest(
      "`previous_response_id` and `rerun_from` are mutually exclusive — a replayed run continues the run it continued",
      "previous_response_id",
    );
  }
  if (!answer) await assertExplicitModelExists(c.get("orgId"), body.modelId);
  const options = launchOptions(body);
  const { dependencyOverrides } = options;

  // Omitted ⇒ the latest PUBLISHED version. The working copy is
  // opt-in via `version=draft`, and only for a caller who can WRITE the
  // agent — the resolver honours the selector, this decides who may name it.
  await assertDraftSelectorAllowed(c, agent.id, version);
  const { agent: effectiveAgent, overrideVersionLabel } = await resolveAgentRunVersion(
    agent,
    version,
  );
  const input = inputFor ? inputFor(effectiveAgent) : body.input;

  // Same-agent gate for `rerun_from` — replaying another agent's run
  // input is rejected with 409 `rerun_agent_mismatch`.
  const replayed = await resolveReplayedRun(c, { ...body, input }, agent.id);
  const previousRunId = body.previous_response_id ?? replayed?.continued?.runId;
  // Replayed without the context it answered, a turn would mean something else.
  if (previousRunId === null) throw previousContextUnavailable(body.rerun_from!);
  const continuation = await requestedContinuation(c, previousRunId, {
    saved: { agent, overrideVersionLabel },
    replays: replayed?.runId,
  });
  const openingEntries = application
    ? await openingResults(getSpaceScope(c), continuation, application.results)
    : [];
  // A dependency opted into its working copy is the same act as
  // `version=draft` on the agent, one package down: the authority that
  // decides is the OVERRIDDEN package's, so ask it per entry — after the
  // effective manifest has said the key names a dependency at all.
  await assertDependencyDraftOverridesAllowed(
    c,
    dependencyOverrides,
    effectiveAgent.manifest as unknown as Record<string, unknown>,
  );

  const definition = await savedAgentDefinition({
    agent: effectiveAgent,
    overrideVersionLabel,
    options,
    ...getSpaceScope(c),
    actor: getActor(c),
    // Opt-in only: absent header ⇒ null ⇒ a 409 with no connect link.
    connectOffers: connectOfferPolicyFromRequest(c),
    launchSpaces: launchSpacesLookup(c, ["agents:run"], { version, dependencyOverrides }),
  });
  const from = requestLaunchedFrom(c);
  // An application is not the person at their screen, whatever it authenticates with.
  const launchedFrom: LaunchedFrom =
    application && !from.byLoop ? { byLoop: false, ceiling: null } : from;
  return launchForRequest(c, launchedFrom, definition, {
    input,
    replayed: replayed?.input,
    continuation,
    answer: answer ?? replayed?.answer,
    launchedBy,
    // Empty for one that only answers calls: it is the application's to send again all the same.
    clientTools:
      application && (application.tools.length > 0 || openingEntries.length > 0)
        ? application.tools
        : undefined,
    openingEntries,
  });
}

/** Launch the inline run of `body` for the request's caller, as {@link launchAgentRun} an agent's. */
export async function launchInlineRun(
  c: Context<AppEnv>,
  body: InlineRunBody,
  answer?: QuestionReply,
) {
  if (!answer) await assertExplicitModelExists(c.get("orgId"), body.modelId);
  const { modelIdOverride, generationConfigOverride } = launchOptions(body);
  const continuation = await requestedContinuation(c, body.previous_response_id);
  const definition = await inlineDefinition(
    {
      body,
      ...getSpaceScope(c),
      actor: getActor(c),
      connectOffers: connectOfferPolicyFromRequest(c),
      launchSpaces: launchSpacesLookup(c, ["agents:write", "agents:run"]),
      authorizeDependencies: (manifest) => assertLaunchDependenciesAccessible(c, manifest),
    },
    { modelIds: modelIdOverride ? [modelIdOverride] : [], generationConfigOverride },
  );
  return launchForRequest(c, requestLaunchedFrom(c), definition, {
    input: body.input,
    continuation,
    answer,
  });
}

/**
 * Launch the run that answers `asked` with `reply`, for the request's caller: what that run ran, as
 * it ran it. `agent` is the saved agent the route's guards loaded; none for an inline run.
 */
export async function launchAnswer(
  c: Context<AppEnv>,
  asked: AskedRun,
  agent: LoadedPackage | undefined,
  {
    reply,
    connectionOverrides,
  }: { reply: QuestionReply; connectionOverrides?: ConnectionOverrides },
) {
  const scope = getSpaceScope(c);
  const by = continuesAs(c);
  // Before what the launch asks for: whoever may not answer, or comes second, has nothing to fix.
  await assertAwaits(db, scope.orgId, asked, by);
  // A system agent ships its definition: it has no version to name.
  const version = agent?.source === "system" ? undefined : asked.versionRef;
  const manifest = agent
    ? (await resolveAgentRunManifest(agent, version)).agent.manifest
    : continuedManifest(asked.manifest);
  const kept = await keptOptions(scope, by.actor, manifest, asked);
  const body = {
    ...kept,
    connection_overrides: presentOrUndefined({
      ...kept.connection_overrides,
      ...connectionOverrides,
    }),
    previous_response_id: asked.id,
  };
  return agent
    ? launchAgentRun(c, { agent, version, body, answer: reply })
    : launchInlineRun(c, { ...body, manifest, prompt: asked.prompt }, reply);
}

/** The options of `body`, one that carries no information (`{}`, `null`) being absent. */
function launchOptions(body: RunRequestBody): LaunchOptions {
  return {
    modelIdOverride: body.modelId ?? undefined,
    generationConfigOverride: presentOrUndefined(body.generation),
    connectionOverrides: body.connection_overrides,
    // A map on the run says "not reproducible from `version_ref` alone": an empty one must not.
    dependencyOverrides: presentOrUndefined(body.dependency_overrides),
  };
}

async function launchForRequest(
  c: Context<AppEnv>,
  launchedFrom: LaunchedFrom,
  definition: RunDefinition,
  request: Parameters<typeof launchRun>[2],
) {
  const runner = await resolveRunnerContext(c);
  const { runId, warnings } = await launchRun(
    {
      caller: requestInputCaller(c),
      payerUserId: requestPayerUserId(c),
      apiKeyId: c.get("apiKeyId") ?? undefined,
      launchOrigin: dispatchOrigin(c),
      launchedFrom,
      traceparent: runTraceparent(c),
      runnerName: runner.name,
      runnerKind: runner.kind,
      audit: (events) => recordAuditsFromContext(c, events),
    },
    definition,
    request,
  );
  // The bare created run resource, as `GET /runs/:id` gives it: the full launched state without a
  // follow-up read. A miss is a teardown that raced the creation: no partial body for a typed client.
  const run = await readRunInRequestSpace(c, runId);
  if (!run) throw internalError();
  return { run, warnings };
}
