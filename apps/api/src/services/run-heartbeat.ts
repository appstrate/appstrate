// SPDX-License-Identifier: Apache-2.0

/**
 * A run's proof of life: `runs.last_heartbeat_at`, the column the stall watchdog reads.
 *
 * One write with two callers: the signed heartbeat route, for a runner in a container or on a
 * remote host, and {@link startRunHeartbeat}, the pump the platform process runs for each loop it
 * hosts itself. It is not bounded by the first event: the host IS the runner, so it attests for
 * the whole life of the loop, the start of its sandbox included.
 */

import { and, eq, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../lib/logger.ts";
import { abortLocalRun } from "./run-tracker.ts";

/** Bumps the heartbeat of a run whose sink is open. `false`: the sink is closed or the run is gone. */
export async function recordRunHeartbeat(runId: string): Promise<boolean> {
  const bumped = await db
    .update(runs)
    .set({ lastHeartbeatAt: new Date() })
    .where(and(eq(runs.id, runId), isNull(runs.sinkClosedAt)))
    .returning({ id: runs.id });
  return bumped.length > 0;
}

interface RunHeartbeatOptions {
  /** Defaults to `RUN_HEARTBEAT_INTERVAL_SECONDS`, the cadence a runner beats at. */
  readonly intervalMs?: number;
  /** Injection seam for tests. Defaults to {@link recordRunHeartbeat}. */
  readonly record?: (runId: string) => Promise<boolean>;
}

export interface RunHeartbeatHandle {
  /**
   * Idempotent; no tick is scheduled after it. Resolves once the write in flight, if any, has
   * settled: awaited, no write of this pump lands after it. Never rejects: what a beat throws is
   * logged by the pump.
   */
  stop(): Promise<void>;
}

/**
 * Beats for a loop this process hosts until `stop()`, or until the sink closes. A sink closed
 * under a live loop means its run was finalised elsewhere (the watchdog, another replica, a
 * cancel this process never received): the pump then aborts the loop, once, and stops, since
 * nothing would record what the loop still does. A failed write is retried next tick, the
 * watchdog being the backstop if the database stays out of reach.
 */
export function startRunHeartbeat(
  runId: string,
  options: RunHeartbeatOptions = {},
): RunHeartbeatHandle {
  const intervalMs = options.intervalMs ?? getEnv().RUN_HEARTBEAT_INTERVAL_SECONDS * 1000;
  const record = options.record ?? recordRunHeartbeat;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The current beat; the next is scheduled only from inside it, so beats never overlap.
  let inFlight: Promise<void> = Promise.resolve();

  const schedule = (): void => {
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  const beat = async (): Promise<void> => {
    let open: boolean;
    try {
      open = await record(runId);
    } catch (err) {
      logger.warn("run heartbeat write failed — retrying", {
        runId,
        error: getErrorMessage(err),
      });
      return schedule();
    }
    if (!open) {
      if (stopped) return;
      stopped = true;
      logger.warn("hosted run closed elsewhere — aborting its loop", { runId });
      abortLocalRun(runId);
      return;
    }
    schedule();
  };
  const tick = (): void => {
    if (stopped) return;
    inFlight = beat().catch((err: unknown) => {
      logger.error("run heartbeat beat failed", { runId, error: getErrorMessage(err) });
    });
  };

  schedule();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      return inFlight.catch(() => undefined);
    },
  };
}
