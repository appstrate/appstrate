// SPDX-License-Identifier: Apache-2.0

/**
 * Runner liveness watchdog — the unified stall-detection path for every
 * runner topology.
 *
 * Every run (hosted by this platform, remote CLI, GitHub Action, …) bumps
 * `runs.last_heartbeat_at`:
 *   - `persistEventAndAdvance` on every ingested event
 *   - `recordRunHeartbeat`, from the platform's own pump or a remote runner
 *   - `PATCH /sink/extend`, for a remote run
 * All touch the same column, and the sweep never branches on `run_origin`.
 *
 * ## Two phases, two questions
 *
 * The sweep answers two DIFFERENT questions, and conflating them
 * would kill healthy runs:
 *
 *   1. **stall** — "the runner went quiet": `last_heartbeat_at` slipped past
 *      `stallThresholdSeconds`. Aggressive, because a live runner beats
 *      every `RUN_HEARTBEAT_INTERVAL_SECONDS`.
 *   2. **boot deadline** — "the runner never showed up": the run still has
 *      `last_event_sequence = 0` and blew its `boot_deadline_at`. Generous,
 *      because a sandbox start (image pull, container or microVM boot)
 *      legitimately takes tens of seconds and no runner exists yet to beat.
 *
 * A loop this platform hosts is beaten for by the platform in two stretches.
 * While it waits in the run gate's queue, the gate beats for it and holds its
 * boot deadline past the gate's own bound (`services/run-loop/run-gate.ts`);
 * at the grant the gate re-bases its heartbeat and its boot deadline. From
 * the moment its run flips to `running` and its event sink opens, the loop's
 * own pump beats (`startRunHeartbeat`, `services/run-heartbeat.ts`) through its
 * sandbox start, its turns and its `outputs/` sweep, and stops just before its
 * terminal is written. So predicate (1) does not fire while it waits, starts
 * or publishes — and predicate (2) is what stops that attestation from
 * becoming unfalsifiable when no event ever comes. Same split as
 * Kubernetes `startupProbe` (generous, gates the rest) vs `livenessProbe`
 * (aggressive, owns steady state). Each predicate finalises with its own
 * error message, so the run detail says what actually happened instead of
 * blaming a runner that never got to exist.
 *
 * This service sweeps the active runs whose sink is open and that match either
 * predicate, whoever hosts them, and routes each one through the same
 * {@link finalizeRun} used by natural termination and by
 * `synthesiseFinalize`. Each stalled run's workload is also aborted and stopped
 * (same route as user cancel) — bounded, so a wedged daemon or runtime
 * can never block the finalize — because a
 * stalled runner is not necessarily a dead one (e.g. a firecracker
 * microVM that lost network keeps executing and billing).
 * `finalizeRun`'s CAS on `sink_closed_at IS NULL` makes the
 * sweep race-safe against a late event and against the other two paths to
 * a terminal:
 *
 *   watchdog sweep                              ┐
 *   synthesiseFinalize (loop failure, cancel…)  ├─► finalizeRun (CAS) ─► exactly once
 *   the runner's own finalize (in-process/HTTP) ┘
 *
 * Multi-replica safety: wrapping the sweep in
 * `pg_try_advisory_lock(bigint)` means only one replica runs the
 * scan at a time. `try_*` is non-blocking — the losers simply skip the
 * tick. The CAS inside `finalizeRun` is still the final gate; the lock
 * just keeps the system quiet (no redundant scans, no duplicated log
 * noise) under normal conditions.
 *
 * PGlite (embedded mode) does not implement advisory locks, so the
 * sweep falls back to the lock-free path — fine because embedded mode
 * is single-process by definition.
 */

import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db, isEmbeddedDb } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { logger } from "../lib/logger.ts";
import { applyRecoveredOutput, finalizeRun, getRunSinkContext } from "./run-event-ingestion.ts";
import { stopWorkloadAndWait } from "./stop-workload.ts";
import { abortRun } from "./run-tracker.ts";
import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { getErrorMessage } from "@appstrate/core/errors";
import { cancelOrphanedTreeRuns, listOrphanedTreeRuns } from "./run-tree.ts";
import { activeRunStatusValues } from "@appstrate/core/run-status";

/**
 * Stable 64-bit identifier for the advisory lock so concurrent replicas
 * share the same lock — any constant would do, but a fixed literal
 * makes accidental collisions with other services visible in
 * `pg_locks`. Do not reuse for any other sweep.
 */
const WATCHDOG_ADVISORY_LOCK_KEY = 7246811900000001n;

interface RunWatchdogConfig {
  /** How often the sweep runs, in seconds. */
  readonly intervalSeconds: number;
  /** How long a runner can be silent before it's considered stalled, in seconds. */
  readonly stallThresholdSeconds: number;
  /**
   * Hard cap on rows finalised per tick — a safety valve against a
   * cascade of failures hitting thousands of runs at once. Extra rows
   * land in the next tick.
   */
  readonly maxFinalizesPerTick: number;
}

let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;

export async function startRunWatchdog(config: RunWatchdogConfig): Promise<void> {
  stopped = false;
  logger.info("run watchdog started", {
    intervalSeconds: config.intervalSeconds,
    stallThresholdSeconds: config.stallThresholdSeconds,
  });
  scheduleNext(config);
}

export async function stopRunWatchdog(): Promise<void> {
  stopped = true;
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function scheduleNext(config: RunWatchdogConfig): void {
  if (stopped) return;
  // Small per-replica jitter (±15%) on the tick interval keeps multi-
  // replica deployments from hammering the advisory lock in lockstep.
  const jitter = 1 + (Math.random() - 0.5) * 0.3;
  const delayMs = Math.round(config.intervalSeconds * 1000 * jitter);
  watchdogTimer = setTimeout(() => {
    void runWatchdogTick(config).finally(() => scheduleNext(config));
  }, delayMs);
}

/**
 * Single watchdog sweep: find stalled runs, finalize each as `failed`,
 * return the number of rows finalized. Exported for tests — production
 * code calls {@link startRunWatchdog} which schedules ticks on a loop.
 */
export async function runWatchdogTick(config: RunWatchdogConfig): Promise<number> {
  const finalized = await sweepStalledRuns(config);
  // Then the child runs outliving their parent, which never delay a stalled run's end.
  try {
    await cancelOrphanedTreeRuns(
      await underSweepLock((executor) =>
        listOrphanedTreeRuns(executor, config.maxFinalizesPerTick),
      ),
    );
  } catch (err) {
    logger.error("run watchdog: orphaned tree run sweep failed", { error: getErrorMessage(err) });
  }
  return finalized;
}

type Executor = Pick<typeof db, "select">;

/** `read`'s rows, or none when another replica holds the sweep lock. */
async function underSweepLock<T>(read: (executor: Executor) => Promise<T[]>): Promise<T[]> {
  // Candidate collection is always a SELECT — in PostgreSQL mode we
  // wrap it in a transaction that tries the xact-lock first so
  // concurrent replicas don't duplicate scans. Session-scoped locks
  // don't work under postgres.js connection pooling (acquire on
  // connection A, release on connection B, "you don't own this lock"
  // on every other tick); `pg_try_advisory_xact_lock` releases
  // automatically when the tx ends, so the release is implicit and
  // pool-safe. Embedded mode skips the lock entirely — PGlite is
  // single-process by definition.
  //
  // We only hold the lock long enough to collect the candidate IDs;
  // the actual `finalizeRun()` work happens outside the transaction
  // because each finalize opens its own connections for updates,
  // log appends, memory inserts, and webhook dispatch. The CAS on
  // `sink_closed_at IS NULL` inside finalizeRun is the ultimate
  // exactly-once guarantee — the advisory lock is belt-and-suspenders
  // to keep multi-replica log volume sane.
  if (isEmbeddedDb) return read(db);

  return await db.transaction(async (tx) => {
    const raw = await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(${String(WATCHDOG_ADVISORY_LOCK_KEY)}::bigint) AS acquired`,
    );
    const lockRows = raw as unknown as Array<{ acquired: boolean }>;
    if (!lockRows[0]?.acquired) return [];

    return read(tx);
  });
}

async function sweepStalledRuns(config: RunWatchdogConfig): Promise<number> {
  let candidates: WatchdogCandidate[];
  try {
    candidates = await collectCandidates(config);
  } catch (err) {
    logger.error("run watchdog sweep failed", {
      error: getErrorMessage(err),
    });
    return 0;
  }

  if (candidates.length === 0) return 0;

  let finalized = 0;
  for (const candidate of candidates) {
    try {
      if (await finalizeStalledRun(candidate, config.stallThresholdSeconds)) finalized++;
    } catch (err) {
      logger.error("run watchdog failed to finalize stalled run", {
        runId: candidate.id,
        reason: candidate.reason,
        error: getErrorMessage(err),
      });
    }
  }

  if (finalized > 0) {
    logger.warn("run watchdog finalized stalled runs", {
      count: finalized,
      stallThresholdSeconds: config.stallThresholdSeconds,
    });
  }
  return finalized;
}

/** Which predicate matched — decides the error the run is finalised with. */
type WatchdogReason = "stall" | "boot-deadline";

interface WatchdogCandidate {
  readonly id: string;
  readonly reason: WatchdogReason;
  /**
   * Provisioning budget the run was given, in seconds — derived per-row
   * (`boot_deadline_at - started_at`) rather than read from the current env
   * so the message stays true for rows created under an older setting.
   * Only set for `boot-deadline` candidates.
   */
  readonly bootBudgetSeconds?: number;
}

async function collectCandidates(config: RunWatchdogConfig): Promise<WatchdogCandidate[]> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - config.stallThresholdSeconds * 1000);

  // Both predicates in ONE scan. `stall` wins the classification when both
  // hold — a row that has been silent past the stall threshold AND
  // blew its deadline is, from the operator's point of view, a run whose
  // runner went quiet. Each predicate is served by its own partial index.
  const where = and(
    isNull(runs.sinkClosedAt),
    // A run born terminal (`createFailedRun`) never closes its sink.
    inArray(runs.status, [...activeRunStatusValues]),
    or(
      lt(runs.lastHeartbeatAt, cutoff),
      and(
        eq(runs.lastEventSequence, 0),
        isNotNull(runs.bootDeadlineAt),
        lt(runs.bootDeadlineAt, now),
      ),
    ),
  );

  return underSweepLock(async (executor) => {
    const rows = await executor
      .select({
        id: runs.id,
        lastHeartbeatAt: runs.lastHeartbeatAt,
        startedAt: runs.startedAt,
        bootDeadlineAt: runs.bootDeadlineAt,
      })
      .from(runs)
      .where(where)
      .limit(config.maxFinalizesPerTick);

    return rows.map((row) => {
      if (row.lastHeartbeatAt.getTime() < cutoff.getTime()) {
        return { id: row.id, reason: "stall" as const };
      }
      const budgetMs = (row.bootDeadlineAt?.getTime() ?? 0) - row.startedAt.getTime();
      return {
        id: row.id,
        reason: "boot-deadline" as const,
        bootBudgetSeconds: Math.max(1, Math.round(budgetMs / 1000)),
      };
    });
  });
}

/**
 * What stalled, in the run's error: a platform run's loop runs in a platform process (its
 * sandbox, if any, beside it), a remote run's runner on the caller's machine.
 */
function stalledRunMessage(
  candidate: Pick<WatchdogCandidate, "reason" | "bootBudgetSeconds">,
  stallThresholdSeconds: number,
  runOrigin: string,
): string {
  if (runOrigin === "platform") {
    return candidate.reason === "boot-deadline"
      ? `Run never started executing — the run's loop posted no event within its ${candidate.bootBudgetSeconds}s provisioning budget. The platform did not get a run slot or the run's sandbox did not start in time.`
      : `The run's loop stopped reporting — no heartbeat for ${stallThresholdSeconds}s. The platform process running it may have stopped or hung; its sandbox, if it had one, was stopped.`;
  }
  return candidate.reason === "boot-deadline"
    ? `Run never started executing — the runner posted no event within its ${candidate.bootBudgetSeconds}s provisioning budget.`
    : `Runner stopped reporting — no heartbeat for ${stallThresholdSeconds}s. The runner process may have crashed or lost network connectivity.`;
}

async function finalizeStalledRun(
  candidate: WatchdogCandidate,
  stallThresholdSeconds: number,
): Promise<boolean> {
  const runId = candidate.id;
  const run = await getRunSinkContext(runId);
  if (!run) return false;
  // A run that was finalized between the SELECT and this point is
  // handled inside finalizeRun — the CAS on `sink_closed_at IS NULL`
  // makes this call a no-op. We don't gate here to keep the convergence
  // point identical to every other finalize path.

  const result: TerminalRunResult = {
    ...emptyRunResult(),
    status: "failed",
    error: { message: stalledRunMessage(candidate, stallThresholdSeconds, run.runOrigin) },
  };

  // Abort first, as the cancel route does: the launcher's signal is how it
  // tells a requested stop from a sidecar/agent crash (and it then leaves the
  // terminal to us). Pub/sub reaches the owning replica — any replica sweeps.
  abortRun(runId);
  // Stop the workload and WAIT (bounded) for the stop to ack before
  // finalizing — a stalled runner is not necessarily dead (a remote microVM
  // that lost its event path keeps executing and billing with live
  // credentials). Awaiting the stop closes the credential-exposure window in
  // the common case; on a wedged daemon the helper times out and returns
  // false, and we force-finalize anyway (the finalize must never block
  // indefinitely on a wedged runtime).
  const stopped = await stopWorkloadAndWait(runId);
  if (!stopped) {
    logger.warn("run watchdog: stalled run's workload stop unacknowledged, force-finalizing", {
      runId,
    });
  }

  // A runner that stalled AFTER its agent emitted `output` still produced a
  // deliverable — durable as an `output` step, but dropped by this path, which
  // builds its own `emptyRunResult()` instead of going through
  // `synthesiseFinalize`. Payload only: the terminal stays `failed`.
  //
  // Read AFTER the stop: a stalled runner is not necessarily a dead one (see
  // above), so a still-live workload can emit `output` during the stop window
  // — reading before it would miss exactly the payload this exists to save.
  // Same ordering as the cancel path (`abortRun` → `stopWorkloadAndWait` →
  // `synthesiseFinalize`, which reads inside).
  await applyRecoveredOutput(run, result);

  return finalizeRun({ run, result });
}
