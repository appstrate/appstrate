// SPDX-License-Identifier: Apache-2.0

/**
 * The run rate limits enforced in services: per organization, and per run tree.
 *
 * The organization's is keyed by orgId (NOT by user / API key / path) so a single
 * org cannot exhaust platform capacity across its members and service accounts.
 * Enforced at the pipeline level (not middleware) because the orgId is
 * already resolved by the time we reach `prepareAndExecuteRun()`, and
 * because classic + inline + scheduled runs share the same limiter.
 *
 * Redis-backed in multi-instance deployments; single-instance deployments
 * fall back to the in-memory implementation selected by
 * `getRateLimiterFactory()`.
 */

import type { RateLimiterAbstract } from "rate-limiter-flexible";
import { getRateLimiterFactory } from "../infra/index.ts";

type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

function perMinuteLimit(keyPrefix: string) {
  let limiter: RateLimiterAbstract | null = null;
  let currentCap = -1;

  async function getLimiter(cap: number): Promise<RateLimiterAbstract> {
    if (!limiter) {
      const factory = await getRateLimiterFactory();
      limiter = factory.create(cap, 60, keyPrefix);
      currentCap = cap;
    } else if (cap !== currentCap) {
      // Cap changed (e.g. a config reload). DON'T recreate the limiter —
      // recreating installs a fresh in-memory store, dropping every key's
      // in-flight token count, which hands them all a full new burst allowance
      // (and, on the Redis backend, orphans the previous keyPrefix state).
      // `RateLimiterAbstract` exposes a `points` setter that mutates the cap in
      // place while preserving the existing per-key counters.
      limiter.points = cap;
      currentCap = cap;
    }
    return limiter;
  }

  return {
    async check(key: string, cap: number): Promise<RateLimitResult> {
      const l = await getLimiter(cap);
      try {
        await l.consume(key);
        return { ok: true };
      } catch (rej) {
        // Cannot assume rej is a proper object — rate-limiter-flexible sometimes
        // rejects with Error for Redis mishaps.
        const retryAfter =
          rej && typeof rej === "object" && "msBeforeNext" in rej
            ? Math.ceil((rej as { msBeforeNext: number }).msBeforeNext / 1000)
            : 60;
        return { ok: false, retryAfterSeconds: retryAfter };
      }
    },
    reset() {
      limiter = null;
      currentCap = -1;
    },
  };
}

const orgRuns = perMinuteLimit("rl:org-run:");
const treeLaunches = perMinuteLimit("rl:run-tree:");

/**
 * Consume one point for `orgId`. Returns `{ ok: true }` when under the
 * cap, or `{ ok: false, retryAfterSeconds }` when rejected. Never throws.
 */
export const checkOrgRunRateLimit = orgRuns.check;

/** The same for a run tree's launches, keyed by its root run. */
export const checkRunTreeRateLimit = treeLaunches.check;

/** Test-only — drop the cached limiter to force the next call to rebuild. */
export const _resetOrgRunRateLimitForTesting = orgRuns.reset;
