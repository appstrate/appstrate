// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import {
  getRun,
  getRunFull,
  runAgentIdentity,
  deletePackageRuns,
  listPackageRuns,
  listGlobalRuns,
  summarizeGlobalRuns,
} from "../services/state/runs.ts";
import {
  continuesAs,
  inlineAsked,
  launchAgentRun,
  launchAnswer,
  launchInlineRun,
  readRunInRequestSpace,
} from "../services/request-run-launch.ts";
import { cancelRun } from "../services/run-cancel.ts";
import { readAskedRun, readRunQuestion, type AskedRun } from "../services/asked-run.ts";
import { abandonRun } from "../services/run-abandon.ts";
import {
  rateLimit,
  rateLimitAgentLaunch,
  rateLimitInlineLaunch,
} from "../middleware/rate-limit.ts";
import { guardWhen } from "../middleware/handler-marker.ts";
import { idempotency } from "../middleware/idempotency.ts";
import { notFound, conflict, type ResolutionFieldError } from "../lib/errors.ts";
import { assertRunVisible, messageReader, readNamedRun } from "../lib/named-run.ts";
import {
  continuesRun,
  runReadCondition,
  runVisibilityFilter,
  requireRunsRead,
} from "../lib/run-visibility.ts";
import { callerPermissions, callerSpaceGrant, type SpaceGrant } from "../lib/permissions.ts";
import { parseStrictQuery } from "@appstrate/core/list-query";
import { setCursorLinkHeader } from "../lib/pagination-link.ts";
import { getPublicAppOrigin } from "../lib/public-url.ts";
import {
  connectionOverridesSchema,
  dependencyOverridesSchema,
  runInputSchema,
  runMessageSchema,
} from "../lib/launch-schemas.ts";
import { requireActiveAgent, requireAgent, requireInlineCompose } from "../middleware/guards.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { declaredSkillsFillContextWarnings } from "../services/skill-launch-warnings.ts";
import { getActor } from "../lib/actor.ts";
import { markAllRunsRead, markRunRead } from "../services/state/run-reads.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { readRunProgress } from "../services/run-progress.ts";
import { getInlineRunLimits } from "../services/run-limits.ts";
import {
  assertContextFilesFieldAvailable,
  normalizeContextFileUris,
} from "../services/inline-run.ts";
import { agentReadIsSummary, holdsPackageWriteAuthority } from "../lib/package-access.ts";
import { runInlinePreflight } from "../services/inline-run-preflight.ts";
import { activeSpacesForAgentVersion } from "../lib/launch-spaces.ts";
import { withoutConnectOffers } from "../services/connect/preflight-connect-offer.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { toPgSafe } from "@appstrate/db/pg-safe";
import {
  includeMessagesFilter,
  parseGlobalRunFilterQuery,
  parseGlobalRunListQuery,
  parseRunListPage,
  parseRunListFilters,
  runListFilterParams,
  runListPageParams,
} from "../lib/run-list-filters.ts";
import { parseWaitQuery, waitForRunTerminal } from "../services/run-wait.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { CANCELLED_BY_USER } from "@appstrate/core/run-status";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { questionReplySchema, questionReplyShape } from "@appstrate/core/question";
import { respondTranscriptPage, transcriptPageQuerySchema } from "@appstrate/core/transcript-page";
import { listServedEntries, runTranscriptWithheld } from "../services/state/transcript.ts";
import { isChatMessage } from "../services/chat-messages/is-chat-message.ts";
import { canReply } from "../services/chat-messages/reply.ts";
import { conversationOfRun } from "../services/agent-conversations.ts";
import { canMessage } from "../services/run-message.ts";
import { SESSION_ID_PATTERN } from "@appstrate/shared-types/chat/session-id";
import { agentWriter, assertAssistantWrite } from "../services/assistant/lock.ts";

const agentConversationIdSchema = z
  .string()
  .regex(SESSION_ID_PATTERN, { error: "Must be an agent conversation id (chs_ + 32 hex)" });

/**
 * Wire-shape guard for the agent-run body (`POST /agents/{scope}/{name}/run`).
 *
 * `.strict()` on purpose. A body read with a bare `c.req.json()` cast
 * validates nothing: an unknown field is dropped without a trace and a
 * malformed body becomes `{}` — a 201 for a run executing with parameters nobody
 * asked for. That is the failure `assertFieldsUnlocked` states as a rule
 * (`@appstrate/core/input-resolution`). `POST /runs/remote` and the schedule
 * bodies (`routes/schedules.ts`) are `.strict()` too: the four launch surfaces
 * agree.
 *
 * Deep semantics stay downstream in `launchAgentRun` (does the agent declare
 * this dependency, does the replayed run belong to it) — this schema only
 * settles which fields exist and what each may hold.
 */
export const runAgentBodySchema = z
  .object({
    message: runMessageSchema.optional(),
    input: runInputSchema.optional(),
    /**
     * Replay a prior run, under its recorded message and input or the ones sent beside. Emptiness is
     * checked in `resolveReplayedRun`, which owns the message naming the field.
     */
    rerun_from: z.string().optional(),
    /** The finished run of this agent the new one continues; judged by `resolveRunContinuation`. */
    previous_response_id: z.string().min(1).optional(),
    /** The agent conversation the run is a message of; judged by `requestedConversation`. */
    agent_conversation_id: agentConversationIdSchema.optional(),
    modelId: z.string().optional(),
    generation: modelGenerationSettingsSchema.optional(),
    connection_overrides: connectionOverridesSchema.optional(),
    dependency_overrides: dependencyOverridesSchema.optional(),
  })
  .strict();

/**
 * Wire-shape guard for the inline-run body (`POST /runs/inline` +
 * `/inline/validate`). Mirrors the `InlineRunBody` TS type: every field
 * is optional and the semantic validation (manifest/input/AJV) happens
 * downstream in the preflight — this schema only rejects a malformed body or a
 * grossly wrong-typed field (e.g. `input: "foo"`) with a 400 instead of letting
 * it cast through and surface later as a 500.
 *
 * `.strict()`, like the three other launch surfaces. Undeclared here, so a 400:
 * `dependency_overrides`, the manifest this body carries stating its own
 * versions; `rerun_from`, which replays a run of a saved agent.
 */
const inlineRunBodySchema = z
  .object({
    manifest: z.unknown().overwrite(toPgSafe).optional(),
    prompt: z.unknown().overwrite(toPgSafe).optional(),
    message: runMessageSchema.optional(),
    input: runInputSchema.optional(),
    modelId: z.string().nullable().optional(),
    generation: modelGenerationSettingsSchema.optional(),
    /**
     * `appfile://` URIs to mount read-only into the run's input-file directory
     * without declaring a file field in the manifest (fan-in by reference). Entry
     * shape is checked downstream by `normalizeContextFileUris` so the error
     * names the offending URI rather than a Zod path.
     */
    context_files: z.array(z.unknown()).optional(),
    /**
     * Per-integration connection picks for this run (the launch override).
     * The uuid-set rule and the reason it is owned at the schema live with the
     * rule itself, in `lib/launch-schemas.ts`.
     */
    connection_overrides: connectionOverridesSchema.optional(),
    /** The finished inline run the new one continues; judged by `resolveRunContinuation`. */
    previous_response_id: z.string().min(1).optional(),
  })
  .strict();

/**
 * Body of `POST /runs/{id}/answer`: the reply, the message that goes with it, the connections to
 * launch with instead, and the agent conversation it is a message of.
 */
export const runAnswerBodySchema = questionReplyShape
  .extend({
    message: runMessageSchema.optional(),
    connection_overrides: connectionOverridesSchema.optional(),
    agent_conversation_id: agentConversationIdSchema.optional(),
  })
  .transform((body, ctx) => {
    const {
      message,
      connection_overrides: connectionOverrides,
      agent_conversation_id: agentConversationId,
      ...fields
    } = body;
    const { data: reply, error } = questionReplySchema.safeParse(fields);
    if (reply) return { reply, message, connectionOverrides, agentConversationId };
    ctx.addIssue({ code: "custom", message: error.issues[0]!.message });
    return z.NEVER;
  });

// --- Router ---

/** The run each answer names, read ahead of the guards that judge its launch. */
const askedRuns = new WeakMap<Context, AskedRun>();
const askedOf = (c: Context) => askedRuns.get(c)!;

/** A run its caller may not continue is a missing one, as at every door that continues one. */
const readAsked: MiddlewareHandler<AppEnv> = async (c, next) => {
  const run = await readAskedRun(getSpaceScope(c), c.req.param("id")!);
  if (!run || !continuesRun(callerPermissions(c), getActor(c), run))
    throw notFound("Run not found");
  askedRuns.set(c, run);
  return next();
};

const ofSavedAgent = (guard: MiddlewareHandler<AppEnv>) =>
  guardWhen((c) => !askedOf(c).inline, guard);
const ofInlineRun = (guard: MiddlewareHandler<AppEnv>) =>
  guardWhen((c) => askedOf(c).inline, guard);

/** A launch body as the idempotency cache keeps it: no connect link on `warnings`. */
function storedLaunchBody(body: Record<string, unknown>): Record<string, unknown> {
  const { warnings } = body;
  if (!Array.isArray(warnings)) return body;
  return { ...body, warnings: withoutConnectOffers(warnings as ResolutionFieldError[]) };
}

/** The idempotency of a route that launches a run and answers it with a 201. */
export const runLaunchIdempotency = () =>
  idempotency({ replay: replayRun, storedBody: storedLaunchBody });

/** The stored 201 body with its run fields re-read; launch-time `warnings` are kept as stored. */
async function replayRun(c: Context<AppEnv>, response: Response): Promise<Response> {
  if (response.status !== 201) return response;
  const cached = z.looseObject({ id: z.string() }).parse(await response.json());
  const run = await readRunInRequestSpace(c, cached.id, runVisibilityFilter(c));
  if (!run || (c.get("package") && run.packageId !== c.get("package").id)) {
    throw notFound("Run not found");
  }
  return c.json({ ...cached, ...run }, 201, { "Idempotent-Replayed": "true" });
}

const scopedRunListQuery = z.strictObject({ ...runListFilterParams, ...runListPageParams });

/**
 * An agent's list also answers "which runs continue this one" and may hold the messages it answers;
 * a schedule's continue none and are none.
 */
const agentRunListQuery = scopedRunListQuery.extend({
  previous_response_id: z.string().optional(),
  include_messages: includeMessagesFilter,
});

/** Whose messages a run list brings in: no one's unless it was asked for them. */
const listedMessages = (c: Context<AppEnv>, orgId: string, asked: boolean) =>
  asked ? messageReader(c, orgId) : null;

/** Agent and schedule histories read the same visible runs and expose the same pagination. */
export async function respondScopedRunList(
  c: Context<AppEnv>,
  id: string,
  list: typeof listPackageRuns,
  querySchema: z.ZodType<z.infer<typeof agentRunListQuery>> = scopedRunListQuery,
) {
  const query = parseStrictQuery(c, querySchema);
  const scope = getSpaceScope(c);
  const actor = getActor(c);
  const messages = await listedMessages(c, scope.orgId, query.include_messages === "true");
  const result = await list(scope, id, {
    ...parseRunListFilters(query),
    ...parseRunListPage(c, query),
    previousRunId: query.previous_response_id || undefined,
    actor,
    visibility: runReadCondition([callerSpaceGrant(c)], actor, { messages }),
    canReadAgentInput: !agentReadIsSummary(c),
  });
  setCursorLinkHeader({ c, hasMore: result.hasMore, lastId: result.data.at(-1)?.id });
  return c.json(result);
}

/** The global run list over `grants`: `GET /api/runs` and `GET /api/orgs/{orgId}/runs`. */
export async function respondRunList(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const { includeMessages, ...options } = parseGlobalRunListQuery(c);
  const messages = await listedMessages(c, orgId, includeMessages);
  const result = await listGlobalRuns(orgId, grants, options, getActor(c), messages);
  setCursorLinkHeader({ c, hasMore: result.hasMore, lastId: result.data.at(-1)?.id });
  return c.json(result);
}

/** `GET /api/orgs/{orgId}/runs/summary`: what the runs of the same filters add up to. */
export async function respondRunsSummary(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const { includeMessages, ...filters } = parseGlobalRunFilterQuery(c);
  const messages = await listedMessages(c, orgId, includeMessages);
  const summary = await summarizeGlobalRuns(orgId, grants, filters, getActor(c), messages);
  return c.json({ object: "runs_summary", ...summary });
}

const runTranscriptQuerySchema = transcriptPageQuerySchema.extend({
  tool_call_id: z.string().optional(),
});

/** The query of both run reads: `wait` alone, any other parameter is a 400. */
const runReadQuerySchema = z.object({ wait: z.string().optional() }).strict();

/**
 * One run of the spaces of `grants`: `GET /api/runs/{id}` (one grant) and
 * `GET /api/orgs/{orgId}/runs/{id}` (one grant per space). The run is read under
 * the grant of its own space (`runReadCondition`), its `input` shown when that
 * grant reads agent content. Optional `?wait=<seconds|true>` long-poll: holds
 * the request until the run reaches a terminal status or the wait elapses
 * (capped at MAX_WAIT_SECONDS, below typical proxy idle timeouts), then returns
 * the run exactly as the plain call does; a non-terminal status means "poll
 * again". Visibility is verified BEFORE any waiting starts.
 */
export async function respondRun(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const runId = c.req.param("id")!;
  // Validated before touching the DB, so a malformed value 400s even for a
  // run the caller could not read.
  const waitMs = parseWaitQuery(parseStrictQuery(c, runReadQuerySchema).wait);
  const actor = getActor(c);
  const read = () =>
    readNamedRun(c, (visibility) => getRunFull(orgId, grants, runId, actor, visibility), grants);

  const row = await read();
  if (!row) throw notFound("Run not found");
  if (waitMs === 0 || TERMINAL_RUN_STATUSES.has(row.status))
    return c.json(await runDetail(c, row, grants));

  const apiKeyId = c.get("apiKeyId");
  await waitForRunTerminal({
    runId,
    scope: { orgId, spaceId: row.spaceId },
    timeoutMs: waitMs,
    // Per-identity concurrent-waiter cap (same identity keying as the
    // rate-limit middleware). Beyond the cap the wait degrades to no-wait: the
    // fresh read below answers immediately and the client's normal poll-again
    // loop takes over. Documented in the OpenAPI `wait` parameter.
    identity: apiKeyId ? `apikey:${apiKeyId}` : c.get("user").id,
    // Client disconnect aborts the server-side wait — no leaked
    // timers/subscriptions for a response nobody will read.
    signal: c.req.raw.signal,
  });
  // The run can be deleted mid-wait (e.g. DELETE agent runs): the same 404.
  const fresh = await read();
  if (!fresh) throw notFound("Run not found");
  return c.json(await runDetail(c, fresh, grants));
}

/** A run as its page reads it: with what its reader may do of it. */
async function runDetail(
  c: Context<AppEnv>,
  run: EnrichedRun,
  grants: readonly SpaceGrant[] = [callerSpaceGrant(c)],
): Promise<EnrichedRun> {
  const permissions = grants.find((g) => g.spaceId === run.spaceId)?.permissions ?? new Set();
  const [can_reply, question] = await Promise.all([
    canReply(c, run),
    readRunQuestion(run, continuesAs(c), permissions, (id) =>
      holdsPackageWriteAuthority(c, id, run.spaceId),
    ),
  ]);
  const [can_message, agent_conversation_id] = await Promise.all([
    canMessage(c, run, question, permissions),
    conversationOfRun(c, run, permissions),
  ]);
  return { ...run, can_reply, can_message, agent_conversation_id, question };
}

/** The run `runId`, for a caller who may cancel it: the route asks for `runs:cancel`. */
async function runToCancel(c: Context<AppEnv>, runId: string) {
  const run = await getRun(getSpaceScope(c), runId);
  if (!run) {
    throw notFound("Run not found");
  }

  // `runs:cancel` gates the ACTION; visibility gates WHICH rows. A caller
  // without `runs:read-all` — an end-user holding the OIDC-granted scope, an
  // operator — cancels only what it may read, and a run it may not read 404s
  // rather than 403s. Scope alone (org+space) is not enough here.
  await assertRunVisible(c, run);
  return run;
}

/**
 * Cancel the run `runId` for the request's caller; resolves to the run as it ended. One
 * that asked has ended: `POST /runs/{id}/cancel` alone ends its wait.
 */
export async function cancelRequestedRun(c: Context<AppEnv>, runId: string): Promise<EnrichedRun> {
  const run = await runToCancel(c, runId);

  // Verify cancellable
  if (run.status !== "pending" && run.status !== "running") {
    throw conflict("not_cancellable", "This run cannot be cancelled");
  }

  const closed = await cancelRun(runId, CANCELLED_BY_USER);
  // The run's own terminal won the close before the cancellation took
  // effect: it ended as it finished, and the stop is refused like any stop
  // of a run that is no longer cancellable.
  if (!closed) {
    throw conflict("not_cancellable", "This run cannot be cancelled");
  }
  return cancelledRun(c, run);
}

/** Record that the caller ended `run`; resolves to the run as it ended. */
async function cancelledRun(
  c: Context<AppEnv>,
  run: Awaited<ReturnType<typeof runToCancel>>,
): Promise<EnrichedRun> {
  await recordAuditFromContext(c, {
    action: "run.cancelled",
    resourceType: "run",
    resourceId: run.id,
    before: { status: run.status },
    after: { status: "cancelled", packageId: run.packageId },
  });

  // Return the bare updated run resource — read once it is written, so
  // the response reflects the terminal state (`status: "cancelled"`, cost,
  // completed_at). Same DTO and serializer as GET /runs/:id.
  const row = await readRunInRequestSpace(c, run.id);
  if (!row) {
    // The run was readable above; a miss here means a concurrent delete
    // raced the finalize. The resource is gone — surface the same 404 a
    // fresh read would.
    throw notFound("Run not found");
  }
  return row;
}

export function createRunsRouter() {
  const router = new Hono<AppEnv>();

  // POST /api/agents/:scope/:name/run — execute an agent (fire-and-forget, returns JSON)
  // `agents:run` launches a PUBLISHED version. Asking for the
  // working copy — `version=draft`, or a draft `dependency_overrides` key — is
  // judged in the handler against the package's home space, and refused there
  // with `403 draft_not_writable`.
  router.post(
    `/agents/${SCOPED_PACKAGE_ROUTE}/run`,
    rateLimitAgentLaunch((c) => `${c.req.param("scope")}/${c.req.param("name")}`),
    requirePermission("agents", "run"),
    requireAgent(),
    // The execution gate, and only here: an agent placed in this space but
    // switched off does not run, a rerun of one of its past runs included —
    // `rerun_from` is a body field of THIS route, so it passes the same door.
    requireActiveAgent(async (c) => {
      const body = await readJsonBody(c, runAgentBodySchema, { allowEmpty: true });
      return activeSpacesForAgentVersion(
        c,
        ["agents:run"],
        c.req.query("version"),
        body.dependency_overrides,
      );
    }),
    runLaunchIdempotency(),
    async (c) => {
      // Body first: it is a property of the request, so a body this surface
      // cannot honour fails before any lookup. `allowEmpty` keeps the launch
      // contract "no body == no input" (a run whose input is entirely resolved
      // from stored values needs no body at all) while MALFORMED JSON 400s
      // instead of being swallowed into `{}` and launched as an input-less run.
      const body = await readJsonBody(c, runAgentBodySchema, { allowEmpty: true });
      const { run, warnings } = await launchAgentRun(c, {
        agent: c.get("package"),
        version: c.req.query("version"),
        body,
      });
      return c.json({ ...run, warnings }, 201);
    },
  );

  // GET /api/agents/:scope/:name/runs — list runs for an agent
  router.get(`/agents/${SCOPED_PACKAGE_ROUTE}/runs`, requireRunsRead, requireAgent(), (c) =>
    respondScopedRunList(c, c.get("package").id, listPackageRuns, agentRunListQuery),
  );

  // GET /api/runs — global run list across the space, keyset-paged on `startingAfter` (a run
  // id) + `limit`.
  router.get("/runs", requireRunsRead, (c) =>
    respondRunList(c, getSpaceScope(c).orgId, [callerSpaceGrant(c)]),
  );

  // PUT /api/runs/read-all — the caller reads every run of the space. Bulk
  // mutation: returns a documented operation result ({ updated_count }).
  router.put("/runs/read-all", requireRunsRead, async (c) => {
    const updated = await markAllRunsRead(getSpaceScope(c), getActor(c));
    return c.json({ updated_count: updated });
  });

  // PUT /api/runs/:id/read — the caller reads one run (the run-detail page
  // calls it on open). Idempotent 204: a missing run or one the caller holds no
  // read state for is a no-op, not a 404.
  router.put("/runs/:id/read", requireRunsRead, async (c) => {
    await markRunRead(getSpaceScope(c), c.req.param("id")!, getActor(c));
    return c.body(null, 204);
  });

  // GET /api/runs/:id — one run of the space (`respondRun`).
  router.get("/runs/:id", requireRunsRead, (c) =>
    respondRun(c, getSpaceScope(c).orgId, [callerSpaceGrant(c)]),
  );

  // GET /api/runs/:id/transcript — one page of the run's transcript, as the API serves entries
  // (`listServedEntries`, no provider state). `after` is the last entry id the caller holds; the
  // CLI's remote tail polls with it.
  router.get("/runs/:id/transcript", requireRunsRead, rateLimit(120), async (c) => {
    const { tool_call_id } = parseStrictQuery(c, runTranscriptQuerySchema);
    const runId = c.req.param("id")!;
    const scope = getSpaceScope(c);
    const exec = await getRun(scope, runId);
    if (!exec) throw notFound("Run not found");
    await assertRunVisible(c, exec);

    const withheld = await runTranscriptWithheld(scope, runId, callerPermissions(c));
    // Empty reads as absent, as `after` does.
    const toolCallId = tool_call_id || undefined;
    return respondTranscriptPage(c, getPublicAppOrigin(), (page) =>
      listServedEntries({ orgId: scope.orgId }, { runId }, { ...page, toolCallId }, withheld),
    );
  });

  // GET /api/runs/:id/progress — where the run and the runs launched below it stand, each under the
  // read rule of `GET /api/runs/:id`.
  router.get("/runs/:id/progress", requireRunsRead, rateLimit(120), async (c) => {
    parseStrictQuery(c, z.strictObject({}));
    const { orgId } = getSpaceScope(c);
    const runId = c.req.param("id")!;
    const progress = await readNamedRun(c, (readable) =>
      readRunProgress({ orgId }, runId, readable),
    );
    if (!progress) throw notFound("Run not found");
    return c.json(progress);
  });

  // POST /api/runs/:id/cancel — cancel a running/pending run, or end the wait of one that asked
  //
  // Funnels through `cancelRun` → `synthesiseFinalize` so the cancellation traverses the
  // exact same terminal-state pipeline as success/timeout/fail: cost is
  // aggregated from `llm_usage`, the runner ledger row settles, and the
  // `onRunStatusChange` broadcast happens exactly
  // once. Pre-fix, this route wrote `status='cancelled'` and closed the sink
  // directly — no terminal broadcast fired and a billing module never debited
  // credits for cancelled runs that had already burned LLM tokens.
  //
  // A run that asked went through it already: `abandonRun` only settles its question, for whoever
  // may answer it. A chat message is answered in its conversation alone, and refused as any that ended.
  router.post("/runs/:id/cancel", requirePermission("runs", "cancel"), async (c) => {
    const run = await runToCancel(c, c.req.param("id")!);
    if (run.status !== "input_required" || isChatMessage(run)) {
      return c.json(await runDetail(c, await cancelRequestedRun(c, run.id)));
    }
    await abandonRun(getSpaceScope(c), run.id, continuesAs(c));
    return c.json(await runDetail(c, await cancelledRun(c, run)));
  });

  // POST /api/runs/:id/answer — launch the run that answers one that asked. Its guards are those of
  // the launch it stands for: the agent's, or the inline one.
  router.post(
    "/runs/:id/answer",
    requirePermission("agents", "run"),
    requireRunsRead,
    readAsked,
    ofSavedAgent(rateLimitAgentLaunch((c) => runAgentIdentity(askedOf(c)))),
    ofSavedAgent(requireAgent((c) => runAgentIdentity(askedOf(c)))),
    // An exchange stays in its space: no other one could launch this run instead.
    ofSavedAgent(requireActiveAgent(async () => [])),
    ofInlineRun(rateLimitInlineLaunch(getInlineRunLimits().rate_per_min)),
    ofInlineRun(requireInlineCompose()),
    runLaunchIdempotency(),
    async (c) => {
      const body = await readJsonBody(c, runAnswerBodySchema);
      const asked = askedOf(c);
      const agent = asked.inline ? undefined : c.get("package");
      const { run, warnings } = await launchAnswer(c, asked, agent, body);
      return c.json({ ...run, warnings }, 201);
    },
  );

  // POST /api/runs/inline — execute an inline (no persisted package) agent.
  // The manifest + prompt travel in the
  // request body; the platform creates a transient shadow package
  // (ephemeral = true), runs it through the existing pipeline, and
  // returns 201 + the bare created run resource (the shadow package id is
  // the run's `packageId` field). The client streams progress via
  // GET /api/realtime/runs/:id (existing SSE endpoint).
  router.post(
    "/runs/inline",
    // Dedicated rate limit — the cap is loaded from INLINE_RUN_LIMITS
    // each time the middleware is constructed. We read it at route-build
    // time; changes to the env require a reboot.
    rateLimitInlineLaunch(getInlineRunLimits().rate_per_min),
    // Composing: mirror of `canComposeInline` (@appstrate/core/permissions),
    // one guard per grant so a refusal names the one missing.
    requireInlineCompose(),
    requirePermission("agents", "write"),
    requirePermission("agents", "run"),
    // The two guards say the caller may compose; every package the posted
    // manifest DEPENDS on is then judged one by one in the handler
    // (`assertLaunchDependenciesAccessible`).
    runLaunchIdempotency(),
    async (c) => {
      const body = await readJsonBody(c, inlineRunBodySchema);
      const { run, warnings } = await launchInlineRun(c, body);
      return c.json({ ...run, warnings }, 201);
    },
  );

  // POST /api/runs/inline/validate — dry-run validator for inline manifests.
  // Runs the full preflight (manifest + input + agent readiness)
  // WITHOUT inserting a shadow package or firing a pipeline. Lets developers
  // iterate on a manifest without creating phantom runs or burning credits.
  // Shares 100% of its validation with POST /api/runs/inline via
  // runInlinePreflight().
  //
  // Same rate_per_min cap as /runs/inline, in a bucket of its own.
  router.post(
    "/runs/inline/validate",
    rateLimit(getInlineRunLimits().rate_per_min),
    // Same guard as the run surface it validates for (`canComposeInline`), and
    // the same per-dependency authority behind it.
    requireInlineCompose(),
    requirePermission("agents", "write"),
    requirePermission("agents", "run"),
    async (c) => {
      const body = await readJsonBody(c, inlineRunBodySchema);

      const { modelIds, preflight } = await inlineAsked(c, body);
      const { agent, warnings } = await runInlinePreflight({ ...preflight, mode: "accumulate" });
      // Same reserved-name rule as the run endpoint — a manifest that validates
      // here must be runnable there.
      assertContextFilesFieldAvailable(body.manifest, body.input);
      normalizeContextFileUris(body.context_files);

      const skillWarnings = await declaredSkillsFillContextWarnings({
        agentManifest: agent.manifest as Record<string, unknown>,
        orgId: c.get("orgId"),
        dependencyOverrides: preflight.dependencyOverrides ?? null,
        packageId: agent.manifest.name,
        modelIds,
        payerUserId: requestPayerUserId(c),
      });
      // Failures never reach this line — the preflight throws problem+json
      // ApiErrors (accumulated) — so a 200 always means `valid: true`.
      return c.json({ valid: true, warnings: [...warnings, ...skillWarnings] });
    },
  );

  // DELETE /api/agents/:scope/:name/runs — delete all runs for an agent
  router.delete(
    `/agents/${SCOPED_PACKAGE_ROUTE}/runs`,
    requirePermission("runs", "delete"),
    // The only run mutation that is not per-row: it spans every run of the
    // agent in the space, so `assertRunVisible` has no row to apply and the
    // space-wide read is what authorizes the span. Without it a principal
    // scoped `runs:delete` alone would delete runs it cannot read.
    requirePermission("runs", "read-all"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);

      // No pre-check here: `deletePackageRuns` counts active runs inside its
      // own transaction, under the per-org run-admission advisory lock, and
      // throws the same 409 `run_in_progress`. A count taken out here would be
      // stale by the time the transaction opens — false assurance, and a
      // second copy of the rule to keep in sync.
      await assertAssistantWrite(agentWriter(c), agent.id);
      const { deleted, messagesKept } = await deletePackageRuns(scope, agent.id);
      await recordAuditFromContext(c, {
        action: "agent.runs_bulk_deleted",
        resourceType: "agent",
        resourceId: agent.id,
        after: { deletedCount: deleted, messagesKept },
      });
      return c.json({ deleted_count: deleted, messages_kept: messagesKept });
    },
  );

  return router;
}
