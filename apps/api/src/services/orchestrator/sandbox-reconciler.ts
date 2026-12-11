// SPDX-License-Identifier: Apache-2.0

/**
 * Sandbox reconciler: stops the sandboxes still running for runs this
 * platform's database records as finished.
 *
 * A run's own teardown stops its sandbox, and the boot orphan pass stops the
 * sandboxes of the runs a dead process left `pending`/`running`. Neither
 * covers a run that reached its terminal status while its sandbox stop did
 * not complete: a shutdown whose finalisation budget ran out, a stop that
 * failed, a sidecar that ignores its own lifetime. Each pass lists the
 * backend's sandboxes ({@link SandboxBackend.listSandboxes}) and stops, by id,
 * those whose run is terminal and has been for longer than
 * {@link SANDBOX_RECONCILE_GRACE_MS}.
 *
 * The database is the ownership proof: an id it does not know belongs to
 * another platform sharing the backend, or to a connect login (whose
 * `connect_` id has no run row), and is left alone; a `pending`/`running` run
 * is never touched. Replicas sharing a database and a backend may stop the
 * same sandbox in the same pass: {@link SandboxBackend.stopSandbox} is
 * idempotent.
 */

import { and, inArray, isNotNull, lt } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { getErrorMessage } from "@appstrate/core/errors";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { logger } from "../../lib/logger.ts";
import { bounded } from "../../lib/bounded.ts";
import { stopSandboxBounded } from "../run-loop/sandbox-session.ts";

/**
 * How long a run must have been terminal before its sandbox is stopped here.
 * The run's own teardown follows its terminal write within seconds (the
 * sidecar's call flush, then a stop bounded at 15 s over a 5 s SIGTERM grace),
 * and a shutdown's finalisation within its 10 s cap: five minutes is far past
 * both, so this never races an owner still stopping its sandbox. It also
 * absorbs clock skew between the replica that stamped `completed_at` and the
 * one reading it.
 */
export const SANDBOX_RECONCILE_GRACE_MS = 5 * 60_000;

/**
 * Time between passes. A pass is one listing on the backend and one indexed
 * query by primary key, so a minute costs little, and a leaked sandbox lives
 * at most the grace plus one interval past its run.
 */
const SANDBOX_RECONCILE_INTERVAL_MS = 60_000;

/** Stops of one pass in flight at once; each is bounded by `stopSandboxBounded`. */
const RECONCILE_CONCURRENCY = 4;

/** Bound on the backend's listing, so a hung backend never holds the passes that follow. */
const RECONCILE_LIST_TIMEOUT_MS = 15_000;

/** How long the shutdown waits for a pass in flight before going on. */
const RECONCILER_STOP_WAIT_MS = 5_000;

/**
 * One pass: stops the sandboxes of `backend` whose run is terminal since
 * before `now - SANDBOX_RECONCILE_GRACE_MS`. Returns how many it asked to
 * stop. Never throws: a failure is logged and the next pass lists again, so a
 * stop that failed is retried then. No stop starts once `proceed` answers false.
 */
export async function reconcileSandboxes(
  backend: SandboxBackend,
  options: { now?: number; proceed?: () => boolean; listTimeoutMs?: number } = {},
): Promise<number> {
  const { now = Date.now(), proceed = () => true } = options;
  const listTimeoutMs = options.listTimeoutMs ?? RECONCILE_LIST_TIMEOUT_MS;
  let ids: readonly string[];
  try {
    const listed = await bounded(backend.listSandboxes(), listTimeoutMs);
    if (listed === "timeout") {
      logger.warn("Listing the sandbox backend's sandboxes did not end in time", {
        timeoutMs: listTimeoutMs,
      });
      return 0;
    }
    ids = listed;
  } catch (err) {
    logger.warn("Could not list the sandbox backend's sandboxes", {
      error: getErrorMessage(err),
    });
    return 0;
  }
  if (ids.length === 0) return 0;

  let finished: { id: string; status: string; completedAt: Date | null }[];
  try {
    finished = await db
      .select({ id: runs.id, status: runs.status, completedAt: runs.completedAt })
      .from(runs)
      .where(
        and(
          inArray(runs.id, [...ids]),
          inArray(runs.status, [...TERMINAL_RUN_STATUSES]),
          isNotNull(runs.completedAt),
          lt(runs.completedAt, new Date(now - SANDBOX_RECONCILE_GRACE_MS)),
        ),
      );
  } catch (err) {
    logger.warn("Could not read the runs of the running sandboxes", {
      error: getErrorMessage(err),
    });
    return 0;
  }

  let asked = 0;
  await mapWithConcurrency(finished, RECONCILE_CONCURRENCY, async (run) => {
    if (!proceed()) return;
    asked++;
    logger.warn("Stopping the sandbox of a finished run", {
      runId: run.id,
      status: run.status,
      completedAt: run.completedAt?.toISOString(),
    });
    await stopSandboxBounded(backend, run.id);
  });
  return asked;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let stopped = true;
let inFlight: Promise<unknown> | null = null;

/**
 * Runs a pass now, then one {@link SANDBOX_RECONCILE_INTERVAL_MS} after each
 * pass ends (passes never overlap). The timer does not keep the process alive.
 * Does nothing on an instance with no sandbox backend (`null`).
 */
export function startSandboxReconciler(backend: SandboxBackend | null): void {
  if (!backend) return;
  stopped = false;
  const tick = (): void => {
    inFlight = reconcileSandboxes(backend, { proceed: () => !stopped })
      .catch((err: unknown) => {
        logger.warn("A sandbox reconciler pass failed", { error: getErrorMessage(err) });
      })
      .finally(() => {
        inFlight = null;
        if (stopped) return;
        timer = setTimeout(tick, SANDBOX_RECONCILE_INTERVAL_MS);
        timer.unref();
      });
  };
  logger.info("sandbox reconciler started", {
    intervalMs: SANDBOX_RECONCILE_INTERVAL_MS,
    graceMs: SANDBOX_RECONCILE_GRACE_MS,
  });
  tick();
}

/**
 * Stops the passes: no new pass and no new stop starts, and a pass in flight
 * is waited for, at most {@link RECONCILER_STOP_WAIT_MS}, so it does not call
 * a backend that is being shut down. Safe to call when it never started.
 */
export async function stopSandboxReconciler(): Promise<void> {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (inFlight) await bounded(inFlight, RECONCILER_STOP_WAIT_MS);
}
