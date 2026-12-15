// SPDX-License-Identifier: Apache-2.0

/**
 * Shutdown gate — what the API still answers between SIGTERM and exit.
 *
 * Three phases, advanced by `lib/shutdown.ts`:
 *
 *   - `serving`  — transparent.
 *   - `draining` — the process waits for its in-flight runs. New work is
 *     refused; the run-scoped surfaces stay open, because a run can only
 *     finish through this API: its inference goes through the metered
 *     llm-proxy, its events and its terminal result are POSTed to the run
 *     sink. Refusing those starves the very runs the drain waits for — the
 *     wait could then only time out, and the run failed on its next LLM call.
 *   - `closing`  — the drain window is over and the teardown (workers,
 *     modules, database) has started. Every mutating request is refused, the
 *     run-scoped ones included: a 503 a runner retries against the successor
 *     beats an answer from half-closed infrastructure.
 *
 * Reads are never gated.
 */

import type { MiddlewareHandler } from "hono";
import { ApiError } from "../lib/errors.ts";
import { isRunScopedPath } from "../lib/auth-paths.ts";

type ShutdownPhase = "serving" | "draining" | "closing";

let phase: ShutdownPhase = "serving";

/** SIGTERM received: refuse new work, keep serving the runs being drained. */
export function beginShutdownDrain(): void {
  phase = "draining";
}

/** The drain window is over (drained or timed out): refuse every write. */
export function endShutdownDrain(): void {
  phase = "closing";
}

/** Has shutdown begun? `/health` then answers `503 draining`, so a load balancer stops routing here. */
export function isShuttingDown(): boolean {
  return phase !== "serving";
}

/** Test-only: reopen the gate. */
export function _resetShutdownGateForTesting(): void {
  phase = "serving";
}

// Every mutating method is gated, not just POST — a PUT/PATCH/DELETE arriving
// mid-shutdown would otherwise slip past and leave a half-applied write behind.
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const SHUTDOWN_RETRY_AFTER_SECONDS = 5;

export function shutdownGate(): MiddlewareHandler {
  return async (c, next) => {
    if (phase === "serving" || !MUTATING_METHODS.has(c.req.method)) return next();
    // The path only says WHO may be calling. Whether the call is served is
    // still the route's decision: the run token and the sink signature both
    // refuse a run that is not live, so nothing here admits a new run — and a
    // run's own platform calls re-enter the app in-process and meet this gate
    // again as the user write or run launch they are.
    if (phase === "draining" && isRunScopedPath(c.req.path)) return next();
    throw new ApiError({
      status: 503,
      code: "shutting_down",
      title: "Service Unavailable",
      detail: "Server is shutting down",
      // Short on purpose: behind a load balancer the retry lands on a live
      // replica (or this one's successor) within seconds, not after the drain.
      retryAfter: SHUTDOWN_RETRY_AFTER_SECONDS,
      // A kept-alive connection would carry the retry back to this process; a new one is routed
      // by the load balancer, which `/health` (`draining`) already steers away from here.
      headers: { Connection: "close" },
    });
  };
}
