// SPDX-License-Identifier: Apache-2.0

/**
 * HMAC-signed routes of a run executed outside the platform process (the
 * remote CLI): its events, its terminal result, its heartbeat, and its run
 * MCP server.
 *
 *   POST /api/runs/:id/events           — one signed CloudEvent
 *   POST /api/runs/:id/events/finalize  — terminal RunResult, idempotent
 *   POST /api/runs/:id/mcp              — the run MCP server of a remote run
 *
 * Authentication is Standard Webhooks HMAC (via `verifyRunSignature` and
 * `verifyRunCallSignature`). No
 * user principal — the request's legitimacy is proven cryptographically.
 * The middleware populates `c.get("run")` with the sink context; handlers
 * consume that and never dereference `c.get("user")` (there isn't one).
 *
 * Contract: this router plus `services/run-event-ingestion.ts`, which owns
 * the signed-event validation. There is no `docs/specs/` directory in this
 * repo.
 */

import { Hono } from "hono";
import { z } from "zod";
import { methodNotAllowed, notFound } from "../lib/errors.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import {
  RUN_ROUTE_RATE_PER_MIN,
  rateLimitByRunId,
  rateLimitRunMcp,
} from "../middleware/rate-limit.ts";
import { verifyRunCallSignature, verifyRunSignature } from "../middleware/verify-run-signature.ts";
import { ingestRunEvent, finalizeRun } from "../services/run-event-ingestion.ts";
import { recordRunHeartbeat } from "../services/run-heartbeat.ts";
import { serveRunMcp } from "../services/run-tools-mcp.ts";
import { parseTokenUsage } from "@appstrate/afps-shared/token-usage";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { getEnv } from "@appstrate/env";
import { logger } from "../lib/logger.ts";
import type { AppEnv } from "../types/index.ts";

// ---------------------------------------------------------------------------
// Body schemas
// ---------------------------------------------------------------------------

/**
 * CloudEvents 1.0 envelope, narrowed to the fields we actually inspect.
 * `data` carries the RunEvent-specific payload; we validate lightly here
 * and let the handler narrow further before dispatch.
 */
export const CloudEventEnvelopeSchema = z
  .object({
    specversion: z.literal("1.0"),
    type: z.string().min(1),
    source: z.string().min(1),
    id: z.string().min(1),
    time: z.iso.datetime(),
    datacontenttype: z.literal("application/json"),
    data: z.record(z.string(), z.unknown()),
    sequence: z.number().int().nonnegative(),
  })
  .strict();

/**
 * Terminal RunResult — the payload HttpSink sends to /finalize.
 *
 * Robustness contract: finalize reports the outcome of an *already-completed*
 * run — the agent loop is over, there is no LLM left to retry. A malformed
 * **cosmetic / side-effect / billing** field (a log line missing its
 * timestamp, a bad `cost`, …) must therefore NEVER fail an otherwise-
 * successful run. Those fields use `.catch(...)` so a present-but-invalid
 * value degrades gracefully (defaulted or dropped) instead of rejecting the
 * whole payload with a 400 that the runner can't recover from.
 *
 * The outcome fields stay strict: `status` is required, and so is `usage` on
 * a `success` (zero tokens → `failed`, see `finalizeRun`).
 */
/** Ingest bounds for the artifacts summary: the producer's, `summarizeArtifacts` in `packages/runner-pi/src/workspace-files.ts`. */
const MAX_ARTIFACTS_FAILED = 1000;
const MAX_ARTIFACT_NAME_LEN = 512;
const MAX_ARTIFACT_CODE_LEN = 64;

/**
 * Clamp an oversized artifacts summary to the ingest bounds BEFORE Zod
 * validation, so a version-skewed container that emits an over-long `failed`
 * list (or over-long name/code strings) still finalizes with a TRUNCATED
 * summary rather than tripping a hard 400. Only SIZE is clamped here; the
 * schema behind it strips unknown keys and `.catch`es anything still invalid,
 * so the whole field degrades to absent rather than failing the finalize. Pure
 * + defensive: any non-object / missing-`failed` input is returned unchanged.
 */
function clampArtifacts(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const obj = input as Record<string, unknown>;
  if (!Array.isArray(obj.failed)) return input;
  const failed = obj.failed.slice(0, MAX_ARTIFACTS_FAILED).map((entry) => {
    if (typeof entry !== "object" || entry === null) return entry;
    const e = entry as Record<string, unknown>;
    return {
      ...e,
      ...(typeof e.name === "string" ? { name: e.name.slice(0, MAX_ARTIFACT_NAME_LEN) } : {}),
      ...(typeof e.code === "string" ? { code: e.code.slice(0, MAX_ARTIFACT_CODE_LEN) } : {}),
    };
  });
  return { ...obj, failed };
}

/**
 * Exported so the tolerance contract above can be unit-tested directly
 * (apps/api/test/unit/finalize-artifacts-tolerance.test.ts) without a DB or a
 * signed request. The route is the only production consumer.
 */
export const RunResultSchema = z
  .object({
    output: z.unknown().nullable().optional(),
    error: z
      .object({
        message: z.string(),
        stack: z.string().optional(),
        // Stable, machine-readable failure code (e.g. `"timeout"`,
        // `"manifest_invalid"`). Bounded length; clamped to a small allowlist
        // before it becomes the `appstrate.run.terminal` `error_code` label, so
        // a runner-controlled string can never explode metric cardinality.
        code: z.string().max(64).optional(),
        context: z
          .object({ error_category: z.string().optional().catch(undefined) })
          .optional()
          .catch(undefined),
      })
      .optional(),
    status: z.enum(terminalRunStatusValues),
    durationMs: z.number().int().nonnegative().optional().catch(undefined),
    // Authoritative token usage for finalize liveness and the terminal
    // `runs.tokenUsage` write. Required on a success (refinement below).
    // Parsed here with its dropped-bands flag, which the handler logs.
    usage: z.unknown().transform(parseTokenUsage).optional(),
    // Authoritative LLM cost in USD for the runner-source contribution.
    // When present, finalize synthesises a runner-source `llm_usage`
    // ledger row from this value if no metric event has landed yet, so
    // `runs.cost` is correct even when `process.exit()` aborts the
    // metric POST. Degrades to undefined on a bad value.
    cost: z.number().nonnegative().optional().catch(undefined),
    // Terminal outputs-sweep summary (files hardening). Snake_case inner
    // keys, matching the persisted `runs.artifacts` column.
    //
    // A SOFT partial-deliverables SIGNAL. Finalize reports the outcome of an
    // ALREADY-FINISHED run, so this cosmetic field must NEVER turn a successful
    // run's finalize into a hard 400 the container cannot recover from (the run
    // would then sit `running` until the watchdog synthesised a timeout, i.e. a
    // successful run reported as failed). It is therefore tolerant end to end:
    //   - size overruns are CLAMPED by `clampArtifacts` before validation (an
    //     over-long `failed` list, over-long name/code strings), mirroring the
    //     producer bounds in `packages/runner-pi/src/workspace-files.ts`;
    //   - unknown keys are STRIPPED rather than rejected. The trio tag rule
    //     (`findRuntimeImageTagMismatch`) refuses a runtime image newer than
    //     the platform at boot, but not in the three places it is blind: a
    //     floating tag rebuilt on one side, a digest-pinned ref, and a platform
    //     with no build identity (a dev box, a preview). There, a newer image
    //     can legitimately add a field to a `failed` entry, and an extra
    //     cosmetic key must not cost the run its finalize;
    //   - anything still invalid degrades to `undefined` via `.catch`, leaving
    //     the column null while the run finalizes normally.
    // Absence is fine too: a run with no workspace has no sweep to report.
    artifacts: z
      .preprocess(
        clampArtifacts,
        z.object({
          status: z.enum(["complete", "partial"]),
          published: z.number().int().nonnegative(),
          failed: z
            .array(
              z.object({
                name: z.string().max(512),
                // Any code, not the runner's current list: a remote run from a CLI of another
                // version may name one this platform does not know, and an enum would drop its
                // whole summary.
                code: z.string().max(64),
              }),
            )
            .max(1000),
        }),
      )
      .optional()
      .catch(undefined),
  })
  .passthrough()
  .superRefine((body, ctx) => {
    if (body.status === "success" && !body.usage?.usage) {
      ctx.addIssue({
        code: "custom",
        path: ["usage"],
        message: 'usage is required when status is "success"',
      });
    }
  });

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * Per-run event-route limits. Parsed from `REMOTE_RUN_EVENT_LIMITS`
 * (JSON string env var) with sensible defaults. Read at router-build
 * time — changes require a restart.
 */
function getRemoteRunEventLimits(): { rate_per_sec: number; burst: number } {
  const raw = getEnv().REMOTE_RUN_EVENT_LIMITS;
  const parsed = raw as { rate_per_sec?: unknown; burst?: unknown };
  const rate =
    typeof parsed.rate_per_sec === "number" && parsed.rate_per_sec > 0 ? parsed.rate_per_sec : 50;
  const burst = typeof parsed.burst === "number" && parsed.burst > 0 ? parsed.burst : 200;
  return { rate_per_sec: rate, burst };
}

export function createRunsEventsRouter(mcpRatePerMin = RUN_ROUTE_RATE_PER_MIN) {
  const router = new Hono<AppEnv>();
  const limits = getRemoteRunEventLimits();
  // rate-limiter-flexible uses points-per-window; `burst` tokens per
  // 1-second window approximates a leaky bucket with `rate_per_sec` sustained.
  // Keep the limiter call site consistent with the existing ratelimit
  // factory (points, windowSec) — seconds window with the burst cap gives
  // per-second bucket semantics, simple and predictable.
  const eventLimiter = rateLimitByRunId(limits.burst, 1);
  // The run MCP server gets a per-minute budget of its own: one point per
  // POST, which carries one MCP message (`initialize`, `tools/list`, a tool
  // call; `serveRunMcp` refuses batches).
  const mcpLimiter = rateLimitRunMcp(mcpRatePerMin, 60);

  // MIDDLEWARE ORDER — the signature guard runs FIRST on every route below,
  // the per-run limiter second. The two limiters key on the `:id` from the
  // URL, so a limiter placed first would let anyone who merely knows a runId
  // burn a legitimate run's ingestion budget with unsigned garbage — a remote
  // DoS on that run's event stream and its tool calls. Verifying first means
  // only the authentic run can spend its own budget.
  //
  // What bounds the work done BEFORE authentication (one `getRunSinkContext`
  // DB read per attempt, including a flood of random runIds) is not these
  // limiters but the coarse per-IP FAILURE budget inside the guard itself
  // (`assertRunSinkAuthBudget` / `recordRunSinkAuthFailure`,
  // `middleware/rate-limit.ts`): it charges only REJECTED attempts, so signed
  // traffic from a fleet of runners behind one NAT egress address is never
  // throttled while an unauthenticated flood is capped.
  //
  // No handler depends on the limiter having run: the two limiters are
  // `emitHeaders: false` (no response header the handler reads) and their only
  // effect is consuming a point or throwing 429.

  router.post("/runs/:id/events", verifyRunSignature, eventLimiter, async (c) => {
    // verifyRunSignature populated these. The runtime assertion is a
    // belt-and-suspenders against refactoring mistakes (types say
    // optional because AppEnv.Variables is a union with auth-less HMAC
    // paths; verifyRunSignature always sets them).
    const run = c.get("run")!;
    const webhookId = c.get("webhookId")!;

    const envelope = await readJsonBody(c, CloudEventEnvelopeSchema);

    const outcome = await ingestRunEvent({
      run,
      envelope,
      webhookId,
    });

    return c.json({
      ok: true,
      outcome: outcome.status,
      ...(outcome.status !== "replay" ? { sequence: outcome.sequence } : {}),
    });
  });

  router.post("/runs/:id/events/finalize", verifyRunSignature, eventLimiter, async (c) => {
    const run = c.get("run")!;

    // Zod's `unknown()` fields parse to `unknown` (not `unknown | null`);
    // we project explicitly to the runtime's RunResult shape so the
    // service's type checks are enforced without a cast.
    const d = await readJsonBody(c, RunResultSchema);
    const usage = d.usage?.usage ?? undefined;
    if (d.usage?.tiersDropped) {
      logger.warn("usage: malformed tier bands dropped", { runId: run.id, seam: "finalize" });
    }
    const result: TerminalRunResult = {
      output: d.output ?? null,
      ...(d.error ? { error: d.error } : {}),
      status: d.status,
      ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
      ...(usage ? { usage } : {}),
      ...(d.cost !== undefined ? { cost: d.cost } : {}),
      ...(d.artifacts !== undefined ? { artifacts: d.artifacts } : {}),
    };

    await finalizeRun({ run, result });

    return c.json({ ok: true });
  });

  // POST /api/runs/:id/events/heartbeat — runner-driven keep-alive.
  //
  // Same HMAC auth as event ingestion (the run secret, no user principal),
  // so the runner calls it through the same helper. Intentionally distinct from
  // `PATCH /sink/extend` which uses API-key auth for the human/CLI-user
  // owner-side lifecycle control: here the runner itself proves it is
  // alive without touching the event stream.
  //
  // Side effect: bumps `last_heartbeat_at = now()` atomically on an
  // open-sink row. No sequence advance, no log row, no ordering
  // semantics. The watchdog reads `last_heartbeat_at` exclusively,
  // so this endpoint is the minimum-viable liveness beacon.
  router.post("/runs/:id/events/heartbeat", verifyRunSignature, eventLimiter, async (c) => {
    const run = c.get("run")!;
    // A sink closing meanwhile is not an error here: the runner's next
    // event will observe 410 anyway, no need to race.
    await recordRunHeartbeat(run.id);
    return c.json({ ok: true });
  });

  // POST /api/runs/:id/mcp — the run MCP server (`@appstrate/platform`
  // tools) for the host executing a remote run, authenticated like the routes
  // above: the signature covers the exact request body, and each `webhook-id`
  // is single-use (a replay is a 409). The tools write in
  // the run's actor scope at call time.
  //
  // Remote runs only. A platform run's container holds the sink secret too
  // (it signs its events), but it reaches these tools through its sidecar,
  // which serves only the tools the agent selected; signing here would hand
  // it all six. A platform run answers the 404 of an unknown run.
  router.post("/runs/:id/mcp", verifyRunCallSignature, mcpLimiter, async (c) => {
    const run = c.get("run")!;
    if (run.runOrigin !== "remote") throw notFound(`run ${run.id} not found`);
    return serveRunMcp(c, run);
  });
  // The stateless server has no GET stream and no session to DELETE: every
  // other verb is a 405 with `Allow: POST`, as the Streamable HTTP transport
  // requires of a server that offers no GET stream.
  router.all("/runs/:id/mcp", () => {
    throw methodNotAllowed(["POST"]);
  });

  return router;
}
