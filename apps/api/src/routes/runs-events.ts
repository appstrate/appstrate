// SPDX-License-Identifier: Apache-2.0

/**
 * HMAC-signed routes of a run executed outside the platform process (the
 * remote CLI): its events, its terminal result, its heartbeat, and its run
 * MCP server.
 *
 *   POST /api/runs/:id/events           — one signed CloudEvent
 *   POST /api/runs/:id/events/finalize  — terminal RunResult, idempotent
 *   POST /api/runs/:id/events/heartbeat — keep-alive
 *   POST /api/runs/:id/mcp              — the run MCP server of a remote run
 *
 * Authentication is Standard Webhooks HMAC (via `verifyRunSignature` and
 * `verifyRunCallSignature`). No user principal — the request's legitimacy is
 * proven cryptographically. A run the platform hosts answers the 404 of an
 * unknown run. The middleware populates `c.get("run")` with the sink context;
 * handlers consume that and never dereference `c.get("user")` (there isn't one).
 *
 * The events' persistence lives in `services/run-event-ingestion.ts`.
 */

import { Hono } from "hono";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { z } from "zod";
import { methodNotAllowed } from "../lib/errors.ts";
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
import { reportedRunStatusValues } from "@appstrate/core/run-status";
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
    status: z.enum(reportedRunStatusValues),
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
    // The sequence of the last event the runner handed out: what it is past the
    // last stored one was lost. Degrades to undefined, which claims no loss.
    lastSequence: z.number().int().nonnegative().optional().catch(undefined),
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

    const envelope = await readJsonBody(c, CloudEventEnvelopeSchema.overwrite(toPgSafe));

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
    const d = await readJsonBody(c, RunResultSchema.overwrite(toPgSafe));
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
      ...(d.lastSequence !== undefined ? { lastSequence: d.lastSequence } : {}),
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
  router.post("/runs/:id/mcp", verifyRunCallSignature, mcpLimiter, async (c) => {
    const run = c.get("run")!;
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
