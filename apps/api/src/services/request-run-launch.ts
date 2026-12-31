// SPDX-License-Identifier: Apache-2.0

/** The launch of a run by an HTTP request, whatever the wire format of its route. */

import { eq } from "drizzle-orm";
import type { Context } from "hono";
import type { RunLauncher } from "@appstrate/afps-runtime/bundle";
import { readAgentMessage, type LaunchMessage } from "@appstrate/core/agent-message";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import type { QuestionReply } from "@appstrate/core/question";
import { currentTraceparent, telemetryTrustsIncomingTrace } from "@appstrate/core/telemetry";
import { asRecord } from "@appstrate/core/safe-json";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import type { AppEnv, LoadedPackage } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { connectOfferPolicyFromRequest } from "../lib/connect-offer-policy.ts";
import { ApiError, internalError, invalidRequest } from "../lib/errors.ts";
import { dispatchOrigin } from "../lib/internal-dispatch.ts";
import { presentOrUndefined } from "../lib/launch-schemas.ts";
import { launchSpacesLookup } from "../lib/launch-spaces.ts";
import {
  assertDependencyDraftOverridesAllowed,
  assertDraftSelectorAllowed,
  assertLaunchDependenciesAccessible,
} from "../lib/package-access.ts";
import { callerPermissions, callerSpaceGrant } from "../lib/permissions.ts";
import { issuingRun } from "../lib/run-bearer.ts";
import { continuesRun, type runVisibilityFilter } from "../lib/run-visibility.ts";
import { resolveRunnerContext } from "../lib/runner-context.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { isDashboardSession } from "../middleware/require-dashboard-session.ts";
import { resolveAgentRunVersion } from "./agent-version-resolver.ts";
import { askedVersion, continuedManifest, optionsInForce, type AskedRun } from "./asked-run.ts";
import { assertSendsInChat, type ConversationMove } from "./agent-conversations.ts";
import { assistantOwner } from "./assistant/lock.ts";
import { recordAuditsFromContext } from "./audit.ts";
import { openingResults, type ClientToolResult } from "./client-tool-results.ts";
import { normalizeContextFileUris } from "./inline-run.ts";
import { requestPayerUserId } from "./model-providers/credential-chain.ts";
import { assertExplicitModelExists } from "./org-models.ts";
import { requestLaunchedFrom, type LaunchedFrom } from "./platform-ceiling.ts";
import { resolveReplayedRun } from "./replayed-run.ts";
import { requestInputCaller } from "./request-files.ts";
import { sentMessage, type LaunchRequest } from "./request-resolution.ts";
import { assertAwaits, type AnswerDoor } from "./run-answer.ts";
import {
  previousContextUnavailable,
  resolveRunContinuation,
  type RunContinuation,
  type SavedAgentLaunch,
} from "./run-continuation.ts";
import {
  inlineDefinition,
  launchRun,
  savedAgentDefinition,
  type LaunchOptions,
  type RunDefinition,
} from "./run-launch.ts";
import type { ParentScope } from "./run-tree.ts";
import { apartScope } from "./run-tree-launch.ts";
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

/**
 * The run or the chat message whose loop makes the request, known by its own bearer or by the origin
 * this process hands what it serves for one; `undefined` for a person, an application or a key.
 */
export const loopRunId = (c: Context<AppEnv>): string | undefined =>
  issuingRun(c)?.id ?? dispatchOrigin(c)?.runId;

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
  message?: LaunchMessage | undefined;
  input?: Record<string, unknown> | undefined;
  /** Nullable on the inline surface only (`null` == "no override"). */
  modelId?: string | null | undefined;
  generation?: ModelGenerationSettings | undefined;
  connection_overrides?: ConnectionOverrides | undefined;
  dependency_overrides?: Record<string, string> | undefined;
}

/** What a launch asks of its agent, and what its door cannot send. */
export type AskedOfAgent = Partial<
  Pick<LaunchRequest, "message" | "reportedHistory" | "input" | "sendsFiles" | "sendsParameters">
>;

interface AgentRunLaunch {
  /** The agent the route's guards loaded and found active in the space. */
  agent: LoadedPackage;
  /** The version selector; absent, the latest published version. */
  version: string | undefined;
  body: RunRequestBody & {
    rerun_from?: string | undefined;
    previous_response_id?: string | undefined;
    agent_conversation_id?: string | undefined;
  };
  /** What `body` asks, for a route that writes it from what the launched version takes. */
  requestFor?: (agent: LoadedPackage) => AskedOfAgent;
  /** Who receives the run's result, when the launching route knows it. */
  launchedBy?: RunLauncher;
  /**
   * For a route that speaks for the application itself: the tools it executes, and its result of
   * every call the continued run handed over to it, each of which it owes. Any other route leaves
   * it out, and may continue such a run without its calls answered. A question it asked is one of
   * those calls; a message answers it too.
   */
  application?: { tools: readonly ClientTool[]; results: readonly ClientToolResult[] };
  /** The reply it gives the run it continues. */
  answer?: QuestionReply;
}

/** Who the request continues a run as. */
export const continuesAs = (c: Context<AppEnv>) => ({
  actor: getActor(c),
  runId: dispatchOrigin(c)?.runId ?? null,
});

/** The conversation the request's launch joins, of `saved` or, without it, of an inline run. */
async function requestedContinuation(
  c: Context<AppEnv>,
  previousRunId: string | undefined,
  how: { saved?: SavedAgentLaunch } & Pick<AnswerDoor, "again" | "resends"> = {},
): Promise<RunContinuation | undefined> {
  if (previousRunId === undefined) return undefined;
  const permissions = callerPermissions(c);
  const by = continuesAs(c);
  return resolveRunContinuation(getSpaceScope(c), {
    ...how,
    previousRunId,
    mayContinue: (run) => continuesRun(permissions, by.actor, run),
    by,
  });
}

/**
 * The conversation of the caller the launch of `agent`, at the version it runs, is a message of. It
 * goes only to a run of an agent that takes a message, and is no personal assistant: a launch that
 * names it is refused, any other leaves it where it is.
 */
async function requestedConversation(
  c: Context<AppEnv>,
  agent: LoadedPackage,
  { agent_conversation_id: id, previous_response_id, rerun_from }: AgentRunLaunch["body"],
): Promise<ConversationMove | undefined> {
  const lastRunId = rerun_from ?? previous_response_id;
  if (!isDashboardSession(c) || (id ?? lastRunId) === undefined) return undefined;
  const isAssistant = (await assistantOwner(agent.id)) !== null;
  if (isAssistant || readAgentMessage(agent.manifest) === null) {
    if (id === undefined) return undefined;
    if (isAssistant) {
      throw invalidRequest(
        `Agent '${agent.id}' is a personal assistant: its conversations are the chat's own`,
        "agent_conversation_id",
      );
    }
    throw new ApiError({
      status: 400,
      code: "agent_takes_no_message",
      title: "Agent Takes No Message",
      detail: `Agent '${agent.id}' takes no message at the version launched: no conversation is held with it`,
      param: "agent_conversation_id",
    });
  }
  if (id !== undefined) return { id, lastRunId, opens: rerun_from === undefined };
  return lastRunId === undefined ? undefined : { lastRunId };
}

/** Launch a saved agent for the request's caller; resolves to the created run and its warnings. */
export async function launchAgentRun(c: Context<AppEnv>, launch: AgentRunLaunch) {
  const { agent, version, body, requestFor, launchedBy, application, answer } = launch;

  if (body.previous_response_id !== undefined && body.rerun_from !== undefined) {
    throw invalidRequest(
      "`previous_response_id` and `rerun_from` are mutually exclusive — a replayed run continues the run it continued",
      "previous_response_id",
    );
  }
  await assertExplicitModelExists(c.get("orgId"), body.modelId);

  // Omitted ⇒ the latest PUBLISHED version. The working copy is
  // opt-in via `version=draft`, and only for a caller who can WRITE the
  // agent — the resolver honours the selector, this decides who may name it.
  await assertDraftSelectorAllowed(c, agent.id, version);
  const { agent: effectiveAgent, overrideVersionLabel } = await resolveAgentRunVersion(
    agent,
    version,
  );
  const { message, input, reportedHistory, sendsFiles, sendsParameters }: AskedOfAgent = requestFor
    ? requestFor(effectiveAgent)
    : body;

  // Same-agent gate for `rerun_from` — replaying another agent's run
  // input is rejected with 409 `rerun_agent_mismatch`.
  const replayed = await resolveReplayedRun(c, body.rerun_from, agent.id);
  const previousRunId = body.previous_response_id ?? replayed?.continued?.runId;
  // Replayed without the context it answered, a turn would mean something else.
  if (previousRunId === null) throw previousContextUnavailable(body.rerun_from!);
  const continuation = await requestedContinuation(c, previousRunId, {
    saved: { agent, overrideVersionLabel },
    // It answers a question again as that run did: beside a message or parameters of its own, it
    // would be a second answer.
    again:
      replayed && !sentMessage(message) && !presentOrUndefined(input)
        ? eq(runs.id, replayed.runId)
        : undefined,
    resends: application !== undefined,
  });
  // After the run continued, so that one the caller may not continue stays a missing one.
  if (body.agent_conversation_id !== undefined) {
    await assertSendsInChat(c, body.previous_response_id);
  }
  const opening = application
    ? await openingResults(getSpaceScope(c), continuation, application.results)
    : { entries: [] };
  const manifest = effectiveAgent.manifest as unknown as Record<string, unknown>;
  const options = await optionsInForce(
    getSpaceScope(c),
    continuation,
    manifest,
    launchOptions(body),
    replayed?.runId,
  );
  const { dependencyOverrides } = options;
  // A dependency opted into its working copy is the same act as
  // `version=draft` on the agent, one package down: the authority that
  // decides is the OVERRIDDEN package's, so ask it per entry — after the
  // effective manifest has said the key names a dependency at all.
  await assertDependencyDraftOverridesAllowed(c, dependencyOverrides, manifest);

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
  // Once the agent is judged ready, so that what is wrong with it is said first; before the input is.
  const conversation = application
    ? undefined
    : await requestedConversation(c, effectiveAgent, body);
  const from = requestLaunchedFrom(c);
  // An application is not the person at their screen, whatever it authenticates with.
  const launchedFrom: LaunchedFrom =
    application && !from.byLoop ? { byLoop: false, ceiling: null } : from;
  return launchForRequest(c, launchedFrom, definition, {
    message,
    reportedHistory,
    input,
    sendsFiles,
    sendsParameters,
    replayed,
    continuation,
    answer: answer ?? opening.answer ?? replayed?.answer,
    fromDashboard: !application && isDashboardSession(c),
    conversation,
    launchedBy,
    // Empty for one that only answers calls: it is the application's to send again all the same.
    clientTools:
      application && (application.tools.length > 0 || opening.entries.length > 0)
        ? application.tools
        : undefined,
    openingEntries: opening.entries,
  });
}

/** Launch the inline run of `body` for the request's caller, as {@link launchAgentRun} an agent's. */
export async function launchInlineRun(
  c: Context<AppEnv>,
  body: InlineRunBody,
  answer?: QuestionReply,
) {
  await assertExplicitModelExists(c.get("orgId"), body.modelId);
  const { continuation, parentScope, modelIds, generationConfigOverride, preflight } =
    await inlineAsked(c, body);
  const definition = await inlineDefinition(
    {
      ...preflight,
      connectOffers: connectOfferPolicyFromRequest(c),
      launchSpaces: launchSpacesLookup(c, ["agents:write", "agents:run"]),
    },
    { modelIds, generationConfigOverride },
  );
  return launchForRequest(
    c,
    requestLaunchedFrom(c),
    definition,
    {
      message: body.message,
      input: body.input,
      contextFiles: normalizeContextFileUris(body.context_files),
      continuation,
      answer,
      fromDashboard: isDashboardSession(c),
    },
    parentScope,
  );
}

/** What an inline `body` of the request asks for, judged alike for a launch and for its dry run. */
export async function inlineAsked(c: Context<AppEnv>, body: InlineRunBody) {
  const scope = getSpaceScope(c);
  const continuation = await requestedContinuation(c, body.previous_response_id);
  const stated = launchOptions(body);
  const manifest = asRecord(body.manifest);
  const options = await optionsInForce(scope, continuation, manifest, stated);
  const { modelIdOverride, generationConfigOverride, dependencyOverrides } = options;
  await assertDependencyDraftOverridesAllowed(c, dependencyOverrides, manifest);
  const held = inlineScope(c, { ...body, connection_overrides: options.connectionOverrides });
  return {
    continuation,
    parentScope: held.parentScope,
    modelIds: modelIdOverride ? [modelIdOverride] : [],
    generationConfigOverride,
    preflight: {
      ...scope,
      body: held.body,
      continuation,
      dependencyOverrides,
      actor: getActor(c),
      authorizeDependencies: (declared: Record<string, unknown>) =>
        assertLaunchDependenciesAccessible(c, declared),
    },
  };
}

/** What an inline run is asked as: its body as written, or held to the loop that launches it. */
function inlineScope(c: Context<AppEnv>, body: InlineRunBody) {
  const launcherId = loopRunId(c);
  if (launcherId === undefined) return { parentScope: null, body };
  const { parentScope, manifest, connectionOverrides } = apartScope(
    launcherId,
    body.manifest,
    body.connection_overrides,
  );
  return { parentScope, body: { ...body, manifest, connection_overrides: connectionOverrides } };
}

/**
 * Launch the run that answers `asked` with `reply`, and the message sent with it, for the request's
 * caller: what that run ran, at its version. `agent` is the saved agent the route's guards loaded;
 * none for an inline run. Whoever may not answer, or comes second, is refused first: they have
 * nothing to fix in the rest.
 */
export async function launchAnswer(
  c: Context<AppEnv>,
  asked: AskedRun,
  agent: LoadedPackage | undefined,
  {
    reply,
    message,
    connectionOverrides,
    agentConversationId,
  }: {
    reply: QuestionReply;
    message?: LaunchMessage;
    connectionOverrides?: ConnectionOverrides;
    agentConversationId?: string;
  },
) {
  await assertAwaits(db, c.get("orgId"), asked, continuesAs(c));
  const body = {
    message,
    connection_overrides: connectionOverrides,
    previous_response_id: asked.id,
  };
  if (agent) {
    return launchAgentRun(c, {
      agent,
      version: askedVersion(asked),
      body: { ...body, agent_conversation_id: agentConversationId },
      answer: reply,
    });
  }
  if (agentConversationId !== undefined) await assertSendsInChat(c, asked.id);
  return launchInlineRun(
    c,
    { ...body, manifest: continuedManifest(asked.manifest), prompt: asked.prompt },
    reply,
  );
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
  launcherScope: ParentScope | null = null,
) {
  const runner = await resolveRunnerContext(c);
  const { runId, warnings } = await launchRun(
    {
      caller: requestInputCaller(c),
      payerUserId: requestPayerUserId(c),
      apiKeyId: c.get("apiKeyId") ?? undefined,
      launchOrigin: dispatchOrigin(c),
      launchedFrom,
      launcherScope,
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
