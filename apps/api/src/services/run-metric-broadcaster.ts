// SPDX-License-Identifier: Apache-2.0

/**
 * Per-run throttled fan-out for `appstrate.metric` events. Sits between
 * `persistRunEvent` (which calls {@link scheduleRunMetricBroadcast} on every
 * metric persistence) and Postgres `NOTIFY run_metric` (which the realtime
 * SSE service relays to UI subscribers).
 *
 * Why a separate module — the broadcaster reads
 * `runs (org_id, space_id, package_id)` and aggregates the run's
 * ledger spend via {@link computeRunSpend}. Doing that inline in
 * `persistRunEvent` would couple the metric write-through to the broadcast
 * read path (two extra queries inside the ingestion hot path) and force the
 * throttle state to be rebuilt per HTTP request. Lifting the throttle
 * map to module scope keeps it stable across requests.
 *
 * Throttle policy — leading + trailing per run:
 *
 *   - first call for a run fires `pg_notify` immediately
 *   - subsequent calls within {@link THROTTLE_WINDOW_MS} land on a
 *     trailing timer that fires once at the end of the window
 *   - the trailing tick always re-runs the read path, so the broadcast
 *     reflects the latest persisted state at flush time (not the value
 *     captured when the timer was scheduled)
 *
 * This matches the streaming-UI state of the art: emit fast on the
 * leading edge for low latency, coalesce bursts on the trailing edge
 * to bound subscriber load. Idle entries are GC'd via {@link clearRunMetricBroadcastState}
 * once the run finalizes (callers in the run-event-ingestion path).
 *
 * Best-effort: failures in the read or NOTIFY path are logged and
 * dropped — the broadcaster never fails the metric ingestion that
 * triggered it. Realtime UX is non-load-bearing relative to the
 * authoritative `runs.cost` value written at finalize.
 */

import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { eq, sql } from "drizzle-orm";
import { notifyRunMetric, type RunMetricNotifyPayload } from "@appstrate/db/notify";
import { computeRunSpend, readTokenUsage } from "./state/runs.ts";
import { logger } from "../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";

/**
 * How long after a leading-edge broadcast we coalesce subsequent
 * triggers into a single trailing emit. 250 ms balances UI latency
 * (perceptibly live) with subscriber load under bursty metric
 * emission (a tool-heavy turn can fire 5+ metric events per second).
 */
const THROTTLE_WINDOW_MS = 250;

interface ThrottleState {
  /** Timestamp (ms) of the last fired NOTIFY for this run. */
  lastFiredAt: number;
  /** Pending trailing timer, or null if no broadcast is queued. */
  trailingTimer: ReturnType<typeof setTimeout> | null;
}

const throttleByRunId = new Map<string, ThrottleState>();

/**
 * Idle age after which an entry is swept even though no `finalizeRun` ever
 * cleared it. Comfortably above the longest plausible gap between two metric
 * events of a live run, so a sweep never resets the throttle of a run that is
 * actually streaming (and if it did, the only consequence is one extra
 * leading-edge broadcast).
 */
const ENTRY_MAX_IDLE_MS = 15 * 60_000;

/** Minimum interval between sweeps — the sweep is O(map size), so rate-limit it. */
const SWEEP_INTERVAL_MS = 60_000;

let lastSweptAt = 0;

/**
 * Drop entries whose last broadcast is older than {@link ENTRY_MAX_IDLE_MS}.
 *
 * Why a time-based sweep exists at all: the entry is created on the replica
 * that INGESTS the metric event, and only `finalizeRun` removes it — on the
 * replica that receives `/finalize`. Single-container today, so the two are
 * the same process and the explicit clear always lands; the sweep is what
 * keeps that from silently becoming an unbounded map the day the API runs
 * more than one replica. Deliberately piggy-backed on `scheduleRunMetricBroadcast`
 * rather than a `setInterval` — no timer to own, unref, or tear down in tests.
 *
 * Cannot lose a broadcast: an entry with a pending trailing timer is never
 * swept, and sweeping an idle entry only means the run's next metric event
 * fires on the leading edge instead of being coalesced.
 */
function sweepIdleEntries(now: number): void {
  if (now - lastSweptAt < SWEEP_INTERVAL_MS) return;
  lastSweptAt = now;
  for (const [runId, state] of throttleByRunId) {
    if (state.trailingTimer !== null) continue;
    if (now - state.lastFiredAt < ENTRY_MAX_IDLE_MS) continue;
    throttleByRunId.delete(runId);
  }
}

/** Test-only introspection — number of live throttle entries. */
export function activeRunMetricThrottleCount(): number {
  return throttleByRunId.size;
}

/**
 * Schedule a `run_metric` broadcast for the given run. Safe to call on
 * every metric event — the per-run throttle handles coalescing.
 */
export function scheduleRunMetricBroadcast(runId: string): void {
  const now = Date.now();
  // Sweep BEFORE reading the entry, so we never mutate a state object the
  // sweep just detached from the map.
  sweepIdleEntries(now);
  const state = throttleByRunId.get(runId);

  if (!state) {
    // First emit ever for this run — fire on the leading edge so the
    // UI sees the first metric immediately.
    throttleByRunId.set(runId, { lastFiredAt: now, trailingTimer: null });
    void fireBroadcast(runId);
    return;
  }

  const elapsed = now - state.lastFiredAt;
  if (elapsed >= THROTTLE_WINDOW_MS && state.trailingTimer === null) {
    // Window has elapsed and no trailing tick is pending — fire now.
    state.lastFiredAt = now;
    void fireBroadcast(runId);
    return;
  }

  // Coalesce — schedule (or keep) a single trailing tick at window end.
  if (state.trailingTimer !== null) return;
  const delay = Math.max(0, THROTTLE_WINDOW_MS - elapsed);
  state.trailingTimer = setTimeout(() => {
    const current = throttleByRunId.get(runId);
    if (!current) return;
    current.trailingTimer = null;
    current.lastFiredAt = Date.now();
    void fireBroadcast(runId);
  }, delay);
  // Don't keep the event loop alive on shutdown for the trailing tick.
  state.trailingTimer.unref?.();
}

/**
 * Drop the throttle state for a run. Call from `finalizeRun` so a run
 * id never leaks past its lifecycle (the in-memory map is otherwise
 * unbounded for long-lived API processes).
 */
export function clearRunMetricBroadcastState(runId: string): void {
  const state = throttleByRunId.get(runId);
  if (state?.trailingTimer) {
    clearTimeout(state.trailingTimer);
  }
  throttleByRunId.delete(runId);
}

/**
 * Test helper — drop ALL throttle state. Production code never calls
 * this; tests use it between cases to keep state isolated.
 */
export function _resetRunMetricBroadcasterForTests(): void {
  for (const state of throttleByRunId.values()) {
    if (state.trailingTimer) clearTimeout(state.trailingTimer);
  }
  throttleByRunId.clear();
  lastSweptAt = 0;
}

async function fireBroadcast(runId: string): Promise<void> {
  try {
    const payload = await loadRunMetricPayload(runId);
    if (!payload) {
      // Run vanished (deleted, or `package_id` set to NULL by cascade).
      // Drop the throttle entry so a long-lived API process doesn't
      // accumulate a leak entry per orphaned run id — the run will
      // never finalize and `clearRunMetricBroadcastState` would
      // otherwise never be called for it.
      clearRunMetricBroadcastState(runId);
      return;
    }
    // Persist the running cost on the run row so a hard refresh during
    // a streaming run sees the latest value, not stale `null`. Without
    // it the SSE payload is the only path delivering `cost_so_far`: a refresh
    // refetches `runs.cost` (null until finalize) and the UI jumps back to $0. Bounded by the throttle (one UPDATE per 250 ms
    // window per run). Monotonic-max via WHERE keeps a late finalize
    // race or out-of-order tick from regressing the persisted aggregate.
    //
    // The provenance is written in the SAME `set` so the persisted pair can
    // never disagree: a refresh that reads a `partial` total without its
    // caveat marker is the same class of lie as the `$0.0000` this issue is
    // about. Both are best-effort mid-run — `finalizeRun` writes the
    // authoritative pair.
    //
    // Provenance must NOT inherit the cost's magnitude guard. The two facts
    // move independently, and every way of coupling them loses the flagship
    // case: an `unpriced` run accrues tokens and exactly ZERO dollars, so a
    // `cost_so_far > 0` gate would leave `cost_pricing_status` NULL for the
    // whole run and a mid-run refresh would render the confident `$0.0000`
    // this is meant to kill — the live SSE stream being the only honest
    // surface. Likewise a status can WORSEN while the total stands still (the
    // first cached call on a model with no `cacheRead` rate is priced at zero),
    // which a `WHERE cost < new` predicate would swallow.
    //
    // So the monotonicity moves INTO the value: `GREATEST` keeps `cost` from
    // regressing on a late or out-of-order tick, and the row is free to be
    // updated whenever the status needs it. The status itself is recomputed
    // from the whole ledger on every tick, so the newest write is the most
    // informed one; `finalizeRun` still writes the authoritative pair.
    // Still nothing to say when the ledger holds neither dollars nor a verdict
    // (a run that has not spent yet): writing `cost = 0` there would replace a
    // meaningful NULL — "no accounting fact yet" — with a claim of zero spend.
    if (payload.cost_so_far > 0 || payload.cost_pricing_status !== null) {
      await db
        .update(runs)
        .set({
          cost: sql`GREATEST(COALESCE(${runs.cost}, 0), ${payload.cost_so_far})`,
          costPricingStatus: payload.cost_pricing_status,
        })
        .where(eq(runs.id, runId));
    }
    await notifyRunMetric(db, payload);
  } catch (err) {
    logger.warn("run_metric broadcast failed", {
      runId,
      error: getErrorMessage(err),
    });
  }
}

async function loadRunMetricPayload(runId: string): Promise<RunMetricNotifyPayload | null> {
  // Two reads — kept separate because the run row + ledger sum hit
  // different indexes; combining them would force a JOIN on every
  // tick. Both are PK / index lookups, sub-millisecond on healthy
  // PG. The pg_notify is fire-and-forget so the cost is bounded
  // regardless of subscriber count.
  const [runRow] = await db
    .select({
      orgId: runs.orgId,
      spaceId: runs.spaceId,
      // The run's actor: the SSE fan-out gates each metric frame on
      // `runs:read-all` OR ownership, exactly as it gates `run_update`.
      userId: runs.userId,
      endUserId: runs.endUserId,
      messageSessionId: runs.messageSessionId,
      packageId: runs.packageId,
      tokenUsage: runs.tokenUsage,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!runRow) return null;
  // `runs.package_id` is `ON DELETE SET NULL`, so an in-flight metric
  // for a run whose package was just deleted hits this branch. The
  // SSE filter on `packageId` would never match anyway — drop the
  // broadcast so subscribers aren't confused by a payload with a
  // missing package id.
  if (!runRow.packageId) return null;

  // Delegate to `computeRunSpend` — the single read path for aggregate run
  // cost. It carries the (run_id, org_id) tenant scoping (CRIT-07) AND the
  // remote-run mirror-row exclusion; a local SUM here would have to mirror
  // both filters and had already drifted once (missing the mirror exclusion,
  // double-counting live cost for remote runs on the system proxy).
  //
  // The provenance rides along for free (same query, same rows): without it a
  // running unpriced run would stream a confident `$0.0000` and only admit
  // "unpriced" once finalize caches `runs.cost_pricing_status`.
  const { costUsd, pricingStatus } = await computeRunSpend(runId, runRow.orgId);

  return {
    run_id: runId,
    org_id: runRow.orgId,
    space_id: runRow.spaceId,
    user_id: runRow.userId,
    end_user_id: runRow.endUserId,
    message_session_id: runRow.messageSessionId,
    package_id: runRow.packageId,
    token_usage: readTokenUsage(runRow.tokenUsage, runId),
    cost_so_far: costUsd,
    cost_pricing_status: pricingStatus,
  };
}
