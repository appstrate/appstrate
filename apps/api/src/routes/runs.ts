// SPDX-License-Identifier: Apache-2.0

import { dispatchOrigin } from "../lib/internal-dispatch.ts";
import { z } from "zod";
import { Hono } from "hono";
import type { Context } from "hono";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import {
  getRun,
  getRunFull,
  deletePackageRuns,
  listPackageRuns,
  listGlobalRuns,
  summarizeGlobalRuns,
} from "../services/state/runs.ts";
import {
  launchAgentRun,
  readRunInRequestSpace,
  recordFilesConsumed,
  runTraceparent,
} from "../services/agent-run-launch.ts";
import { parseRequestInput } from "../services/input-parser.ts";
import { deleteRunWorkspace } from "../services/run-workspace-storage.ts";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { cancelRun } from "../services/run-cancel.ts";
import { rateLimit, rateLimitAgentLaunch } from "../middleware/rate-limit.ts";
import { idempotency } from "../middleware/idempotency.ts";
import { notFound, conflict, internalError, type ResolutionFieldError } from "../lib/errors.ts";
import {
  runReadCondition,
  runVisibilityFilter,
  assertRunVisible,
  requireRunsRead,
} from "../lib/run-visibility.ts";
import { callerPermissions, callerSpaceGrant, type SpaceGrant } from "../lib/permissions.ts";
import { parseListLimit, parseStrictQuery } from "@appstrate/core/list-query";
import { setCursorLinkHeader } from "../lib/pagination-link.ts";
import { getPublicAppOrigin } from "../lib/public-url.ts";
import { connectionOverridesSchema } from "../lib/launch-schemas.ts";
import { requireActiveAgent, requireAgent, requireInlineCompose } from "../middleware/guards.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { prefixedId } from "@appstrate/db/ids";
import { declaredSkillsFillContextWarnings } from "../services/skill-launch-warnings.ts";
import { getActor } from "../lib/actor.ts";
import { markAllRunsRead, markRunRead } from "../services/state/run-reads.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { readRunProgress } from "../services/run-progress.ts";
import { getInlineRunLimits } from "../services/run-limits.ts";
import {
  assertContextFilesFieldAvailable,
  injectContextFiles,
  normalizeContextFileUris,
  triggerInlineRun,
} from "../services/inline-run.ts";
import { agentReadIsSummary, assertLaunchDependenciesAccessible } from "../lib/package-access.ts";
import { runInlinePreflight } from "../services/inline-run-preflight.ts";
import { connectOfferPolicyFromRequest } from "../lib/connect-offer-policy.ts";
import { activeSpacesForAgentVersion, launchSpacesLookup } from "../lib/launch-spaces.ts";
import { withoutConnectOffers } from "../services/connect/preflight-connect-offer.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  parseGlobalRunFilterQuery,
  parseGlobalRunListQuery,
  parseRunListFields,
  parseRunListFilters,
} from "../lib/run-list-filters.ts";
import { parseWaitQuery, waitForRunTerminal } from "../services/run-wait.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { CANCELLED_BY_USER } from "@appstrate/core/run-status";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { respondTranscriptPage, transcriptPageQuerySchema } from "@appstrate/core/transcript-page";
import { listServedEntries, runTranscriptWithheld } from "../services/state/transcript.ts";

/**
 * Wire-shape guard for the agent-run body (`POST /agents/{scope}/{name}/run`).
 *
 * `.strict()` on purpose. A body read with a bare `c.req.json<RunRequestBody>()`
 * cast validates nothing: an unknown field is dropped without a trace and a
 * malformed body becomes `{}` — a 201 for a run executing with parameters nobody
 * asked for. That is the failure `assertFieldsUnlocked` states as a rule
 * (`@appstrate/core/input-resolution`). `POST /runs/remote` and the schedule
 * bodies (`routes/schedules.ts`) are `.strict()` too: the four launch surfaces
 * agree.
 *
 * Deep semantics stay downstream in `launchAgentRun` (is this dependency
 * spec resolvable, does the replayed run belong to this agent) — this schema
 * only settles which fields exist and of what type.
 */
export const runAgentBodySchema = z
  .object({
    input: z.record(z.string(), z.unknown()).optional(),
    /**
     * Replay a prior run's persisted input. Emptiness and the mutual exclusion
     * with `input` are checked in `resolveReplayedRun`, which owns the message
     * naming the field — neither is a shape.
     */
    rerun_from: z.string().optional(),
    /** The finished run of this agent the new one continues; judged by `resolveRunContinuation`. */
    previous_response_id: z.string().min(1).optional(),
    modelId: z.string().optional(),
    generation: modelGenerationSettingsSchema.optional(),
    connection_overrides: connectionOverridesSchema.optional(),
    dependency_overrides: z.record(z.string(), z.string()).optional(),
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
 * `.strict()`, like the three other launch surfaces. `dependency_overrides`
 * is undeclared here because `triggerInlineRun` does not forward it: a 400,
 * instead of a run that quietly ignores the pin it was handed.
 */
const inlineRunBodySchema = z
  .object({
    manifest: z.unknown().optional(),
    prompt: z.unknown().optional(),
    input: z.record(z.string(), z.unknown()).optional(),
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
     * Declared here so the parse keeps the field for the preflight's readiness
     * gate, which runs BEFORE `parseRequestInput` and would otherwise never see
     * it.
     *
     * The uuid-set rule and the reason it is owned at the schema rather than in
     * `parseRequestInput` live with the rule itself, in `lib/launch-schemas.ts`.
     */
    connection_overrides: connectionOverridesSchema.optional(),
    /**
     * Not a field — a rejection. `rerun_from` is an agent-route concept (replay a
     * cataloged agent's prior input) and means nothing here, so its presence must
     * fail loudly rather than be silently stripped and half-applied: the inline
     * preflight validates the raw `input`, which a replay would not populate.
     *
     * Declared as `z.undefined()` so the rule lives in the schema and travels
     * with it, instead of being re-derived from a second `c.req.json()` read of
     * the same body. It also puts the failure on the documented side of the error
     * convention (see `responses.ts` → `ValidationError`): body-level failures
     * answer `validation_failed` with a populated `errors[]`, and `invalid_request`
     * is for single-field failures OUTSIDE the body. The hand-rolled throw this
     * replaced emitted `invalid_request` from inside a body check.
     */
    rerun_from: z
      .undefined({ error: "`rerun_from` is not supported for inline runs — pass `input` directly" })
      .optional(),
    /** A rejection too: an inline run has no saved agent whose runs it could continue. */
    previous_response_id: z
      .undefined({
        error:
          "`previous_response_id` is not supported for inline runs — it continues a run of a saved agent",
      })
      .optional(),
  })
  .strict();

// --- Router ---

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

const scopedRunListQuery = z.strictObject({
  limit: z.string().optional(),
  startingAfter: z.string().optional(),
  status: z.string().optional(),
  q: z.string().optional(),
  fields: z.string().optional(),
});

/** An agent's list also answers "which runs continue this one"; a schedule's continue none. */
const agentRunListQuery = scopedRunListQuery.extend({
  previous_response_id: z.string().optional(),
});

/** Agent and schedule histories read the same visible runs and expose the same pagination. */
export async function respondScopedRunList(
  c: Context<AppEnv>,
  id: string,
  list: typeof listPackageRuns,
  querySchema: z.ZodType<z.infer<typeof agentRunListQuery>> = scopedRunListQuery,
) {
  const query = parseStrictQuery(c, querySchema);
  const result = await list(getSpaceScope(c), id, {
    limit: parseListLimit(c, { defaultLimit: 20 }),
    ...parseRunListFilters(query),
    fields: parseRunListFields(c),
    startingAfter: query.startingAfter || undefined,
    previousRunId: query.previous_response_id || undefined,
    actor: getActor(c),
    visibility: runVisibilityFilter(c),
    canReadAgentInput: !agentReadIsSummary(c),
  });
  setCursorLinkHeader({ c, hasMore: result.hasMore, lastId: result.data.at(-1)?.id });
  return c.json(result);
}

/** The global run list over `grants`: `GET /api/runs` and `GET /api/orgs/{orgId}/runs`. */
export async function respondRunList(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const filters = parseGlobalRunListQuery(c);
  const result = await listGlobalRuns(orgId, grants, { ...filters, actor: getActor(c) });
  setCursorLinkHeader({ c, hasMore: result.hasMore, lastId: result.data.at(-1)?.id });
  return c.json(result);
}

/** `GET /api/orgs/{orgId}/runs/summary`: what the runs of the same filters add up to. */
export async function respondRunsSummary(c: Context<AppEnv>, orgId: string, grants: SpaceGrant[]) {
  const summary = await summarizeGlobalRuns(
    orgId,
    grants,
    parseGlobalRunFilterQuery(c),
    getActor(c),
  );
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
  const visibility = runReadCondition(grants, actor);
  const read = () => getRunFull(orgId, grants, runId, actor, visibility);

  const row = await read();
  if (!row) throw notFound("Run not found");
  if (waitMs === 0 || TERMINAL_RUN_STATUSES.has(row.status)) return c.json(row);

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
  return c.json(fresh);
}

/**
 * Cancel the run `runId` for the request's caller; resolves to the run as it ended. The route asks
 * for `runs:cancel`; which runs the caller may name is judged here.
 */
export async function cancelRequestedRun(c: Context<AppEnv>, runId: string): Promise<EnrichedRun> {
  const scope = getSpaceScope(c);

  const run = await getRun(scope, runId);
  if (!run) {
    throw notFound("Run not found");
  }

  // `runs:cancel` gates the ACTION; visibility gates WHICH rows. A caller
  // without `runs:read-all` — an end-user holding the OIDC-granted scope, an
  // operator — cancels only what it may read, and a run it may not read 404s
  // rather than 403s. Scope alone (org+space) is not enough here.
  assertRunVisible(c, run);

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

  await recordAuditFromContext(c, {
    action: "run.cancelled",
    resourceType: "run",
    resourceId: runId,
    before: { status: run.status },
    after: { status: "cancelled", packageId: run.packageId },
  });

  // Return the bare updated run resource — read AFTER synthesiseFinalize so
  // the response reflects the terminal state (`status: "cancelled"`, cost,
  // completed_at). Same DTO and serializer as GET /runs/:id.
  const row = await readRunInRequestSpace(c, runId);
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
    assertRunVisible(c, exec);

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
    const progress = await readRunProgress({ orgId }, c.req.param("id")!, runVisibilityFilter(c));
    if (!progress) throw notFound("Run not found");
    return c.json(progress);
  });

  // POST /api/runs/:id/cancel — cancel a running/pending run
  //
  // Funnels through `cancelRun` → `synthesiseFinalize` so the cancellation traverses the
  // exact same terminal-state pipeline as success/timeout/fail: cost is
  // aggregated from `llm_usage`, the runner ledger row settles, and the
  // `onRunStatusChange` broadcast happens exactly
  // once. Pre-fix, this route wrote `status='cancelled'` and closed the sink
  // directly — no terminal broadcast fired and a billing module never debited
  // credits for cancelled runs that had already burned LLM tokens.
  router.post("/runs/:id/cancel", requirePermission("runs", "cancel"), async (c) =>
    c.json(await cancelRequestedRun(c, c.req.param("id")!)),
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
    rateLimit(getInlineRunLimits().rate_per_min),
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
      const orgId = c.get("orgId");
      const spaceId = c.get("spaceId");
      const actor = getActor(c);

      // `rerun_from` is rejected by `inlineRunBodySchema` itself — see the field
      // note there. No second read of the body here.
      const body = await readJsonBody(c, inlineRunBodySchema);

      // Preflight BEFORE any input file streams — a bad manifest or
      // readiness problem 4xxes without touching storage.
      const preflight = await runInlinePreflight({
        orgId,
        spaceId,
        actor,
        body,
        connectOffers: connectOfferPolicyFromRequest(c),
        launchSpaces: launchSpacesLookup(c, ["agents:write", "agents:run"]),
        authorizeDependencies: (manifest) => assertLaunchDependenciesAccessible(c, manifest),
      });

      // ----- Context files (fan-in by reference) -----
      // Both entry paths land on ONE synthesized reserved input field, and the
      // synthesis must happen HERE: `parseRequestInput` below reads the input
      // schema off `preflight.manifest`, so the field has to be declared before
      // it walks the input. Everything after this block is the ordinary file
      // path — ACL (`resolveFilesAcrossSpaces`), byte + count caps, streaming into
      // `files/`, `file_links` — and the platform prompt announces the
      // mounted files exactly as it does for an uploaded file.
      assertContextFilesFieldAvailable(preflight.manifest, body.input);
      // B2 — the explicit argument. Shape-checked first: a malformed URI 400s
      // without spending a file lookup.
      const explicitFileUris = normalizeContextFileUris(body.context_files);
      const { manifest: effectiveManifest, inputPatch } = injectContextFiles(
        preflight.manifest,
        explicitFileUris,
      );
      const effectivePreflight = inputPatch
        ? { ...preflight, manifest: effectiveManifest }
        : preflight;

      // Same input machinery as POST /agents/:scope/:name/run: file fields
      // (`format: uri` + `contentMediaType`) resolve `upload://` /
      // `appfile://` / inline `data:` URIs through the container ACL + caps
      // and stream the bytes into this run's workspace. Minted before parsing
      // for the same reason as the agent route (files stream straight
      // into the run's workspace namespace).
      const runId = prefixedId("run");
      // Flips true the instant `triggerInlineRun` launches the pipeline. Past
      // that point the run OWNS its workspace — a later failure (e.g. the
      // read-back below) must NOT delete a live run's input files.
      let launched = false;
      try {
        const parsed = await parseRequestInput(
          c,
          body,
          runId,
          effectiveManifest.input?.schema
            ? asJSONSchemaObject(effectiveManifest.input.schema)
            : undefined,
          { injectedInput: inputPatch },
        );

        const { packageId, warnings } = await triggerInlineRun({
          orgId,
          spaceId,
          actor,
          payerUserId: requestPayerUserId(c),
          runId,
          preflight: effectivePreflight,
          parsed,
          apiKeyId: c.get("apiKeyId") ?? undefined,
          launchOrigin: dispatchOrigin(c),
          traceparent: runTraceparent(c),
        });
        // Pipeline launched — the run now owns its workspace teardown.
        launched = true;

        await recordAuditFromContext(c, {
          action: "run.triggered",
          resourceType: "run",
          resourceId: runId,
          after: { packageId, origin: "inline" },
        });
        await recordFilesConsumed(c, runId, parsed);

        // 201 + the bare created run resource — same DTO and serializer
        // as GET /runs/:id, same status code as the sibling trigger
        // POST /agents/{scope}/{name}/run. The shadow package id callers used
        // to read from the `packageId` envelope field is the resource's own
        // `packageId`. The run row exists once `triggerInlineRun` resolves
        // (`prepareAndExecuteRun` inserts it before returning).
        const row = await readRunInRequestSpace(c, runId);
        if (!row) {
          // The shadow run was inserted by `triggerInlineRun` and read back on
          // the same scope; a miss means a concurrent teardown deleted it. The
          // 201 contract is the full `Run`, so surface a 500 rather than a
          // partial id-only body that would lie to the typed client.
          // Effectively unreachable in normal operation.
          throw internalError();
        }
        return c.json({ ...row, warnings }, 201);
      } catch (err) {
        // Roll back any input files streamed into the run workspace before
        // the run launched — same pre-launch teardown as the agent route. Once
        // `triggerInlineRun` has launched the pipeline the run owns its own
        // teardown, so a post-launch failure must NOT delete its workspace.
        if (!launched) await deleteRunWorkspace(runId);
        throw err;
      }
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
      const orgId = c.get("orgId");
      const spaceId = c.get("spaceId");
      const actor = getActor(c);
      const body = await readJsonBody(c, inlineRunBodySchema);

      const { manifest, modelIdOverride, warnings } = await runInlinePreflight({
        orgId,
        spaceId,
        actor,
        body,
        mode: "accumulate",
        authorizeDependencies: (manifest) => assertLaunchDependenciesAccessible(c, manifest),
      });
      // Same reserved-name rule as the run endpoint — a manifest that validates
      // here must be runnable there.
      assertContextFilesFieldAvailable(body.manifest, body.input);
      normalizeContextFileUris(body.context_files);

      const skillWarnings = await declaredSkillsFillContextWarnings({
        agentManifest: manifest as Record<string, unknown>,
        orgId,
        dependencyOverrides: null,
        packageId: manifest.name,
        modelIds: modelIdOverride ? [modelIdOverride] : [],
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
      const deleted = await deletePackageRuns(scope, agent.id);
      await recordAuditFromContext(c, {
        action: "agent.runs_bulk_deleted",
        resourceType: "agent",
        resourceId: agent.id,
        after: { deletedCount: deleted },
      });
      return c.json({ deleted_count: deleted });
    },
  );

  return router;
}
