// SPDX-License-Identifier: Apache-2.0

/**
 * The run gate: how many run loops this process drives at once (`RUN_LOOP_MAX_CONCURRENCY`).
 * A separate instance from the chat's, so a burst of schedules cannot starve the chat.
 *
 * A full gate makes the run wait `pending` rather than refusing it, and waiting for capacity is
 * not booting. The wait is bounded by `RUN_BOOT_DEADLINE_SECONDS` from the moment the run joined
 * the queue: past it the gate finalises the run as failed with
 * {@link RUN_CAPACITY_TIMEOUT_ERROR} and takes it out of the queue, nothing started. While it
 * waits the gate keeps its heartbeat fresh and its boot deadline just past that bound, so the
 * watchdog leaves it to the gate while this process lives and fails it at that deadline if the
 * process dies. The grant re-bases the boot deadline on the grant itself: booting starts there.
 * A run whose sink closed while it waited (finalised elsewhere) is aborted out of the queue;
 * aborting its signal (a cancel) does the same.
 *
 * The gate closes when the process starts stopping: from then on it grants nothing, to the runs
 * already waiting or to new ones, so no run starts during the shutdown drain only to be cut. The
 * platform stop then takes the runs it holds ({@link sealRunGate}) and finalises them; a run that
 * reaches the gate after that is finalised at once with {@link PLATFORM_STOPPED_RUN_ERROR}, since
 * no list would ever name it. A run the gate cuts has its signal aborted, as a cancel would.
 *
 * A run waiting on runs it launched gives its slot back for the wait ({@link RunSeat}): a gate
 * full of waiting parents would otherwise never start their children. It takes a slot back ahead
 * of the queued runs ({@link RunGate.reacquire}) before its next model request, so the runs
 * reading a model stream never outnumber the cap.
 */

import { and, eq, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { createConcurrencyGate, type ConcurrencySlot } from "@appstrate/runner-pi";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../../lib/logger.ts";
import { startRunHeartbeat, type RunHeartbeatHandle } from "../run-heartbeat.ts";
import { abortLocalRun } from "../run-tracker.ts";
import {
  PLATFORM_STOPPED_RUN_ERROR,
  RUN_CAPACITY_TIMEOUT_ERROR,
  finalizeCutRun,
} from "./platform-stop.ts";

export interface RunGateStats {
  active: number;
  waiting: number;
  highWaterMark: number;
  max: number;
}

export interface RunGate {
  /**
   * The slot, once one is free and the gate is open. Rejects when the run's signal aborts, and
   * when the gate cuts the run (wait past its bound, or the platform stop has taken its list),
   * in which case the run is finalised and its signal aborted first.
   */
  acquire(runId: string, signal: AbortSignal): Promise<ConcurrencySlot>;
  /**
   * A slot for a run that gave its own back to wait, ahead of every queued run. Already started,
   * it has no boot deadline to hold; once the gate closed it gets none and waits for its signal.
   */
  reacquire(signal: AbortSignal): Promise<ConcurrencySlot>;
  /** Grants nothing from now on. Idempotent. */
  close(): void;
  /** Returns the runs waiting now; every later acquisition is cut at once. */
  seal(): string[];
  stats(): RunGateStats;
  /** The runs waiting for a slot, oldest first. */
  queuedRuns(): string[];
}

interface RunGateOptions {
  max: () => number;
  /** The bound on a wait, and the boot budget the grant gives. Defaults to `RUN_BOOT_DEADLINE_SECONDS`. */
  bootBudgetMs?: () => number;
  /** Defaults to `RUN_HEARTBEAT_INTERVAL_SECONDS`. */
  beatIntervalMs?: number;
  /** Injection seams for tests. Default to {@link holdBootDeadline}, the platform stop's
   * finalisation and the local abort. */
  holdDeadline?: (runId: string, deadlineAt: Date) => Promise<boolean>;
  finalize?: (runId: string, message: string) => Promise<void>;
  abort?: (runId: string) => void;
}

/**
 * Re-bases a run that has not started: a fresh heartbeat and the given boot deadline. `false`
 * when the run reported already or its sink closed.
 */
async function holdBootDeadline(runId: string, deadlineAt: Date): Promise<boolean> {
  const held = await db
    .update(runs)
    .set({ lastHeartbeatAt: new Date(), bootDeadlineAt: deadlineAt })
    .where(and(eq(runs.id, runId), isNull(runs.sinkClosedAt), eq(runs.lastEventSequence, 0)))
    .returning({ id: runs.id });
  return held.length > 0;
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Exported for tests; the process uses the one instance behind {@link acquireRunSeat}. */
export function createRunGate(options: RunGateOptions): RunGate {
  const gate = createConcurrencyGate({
    mode: "queue",
    max: options.max,
    onPeak: ({ highWaterMark, max }) => logger.info("run gate peak", { highWaterMark, max }),
  });
  const budgetMs = options.bootBudgetMs ?? (() => getEnv().RUN_BOOT_DEADLINE_SECONDS * 1000);
  const hold = options.holdDeadline ?? holdBootDeadline;
  const finalize = options.finalize ?? finalizeCutRun;
  const abort = options.abort ?? abortLocalRun;
  const waiting = new Set<string>();
  let closed = false;
  let sealed = false;

  /**
   * Re-bases the boot deadline on the grant, once the queued beat (if any) is stopped and its
   * write settled. A throw on the way releases the slot before it propagates.
   */
  const granted = async (
    runId: string,
    slot: ConcurrencySlot,
    beat?: RunHeartbeatHandle,
  ): Promise<ConcurrencySlot> => {
    try {
      await beat?.stop();
      await hold(runId, new Date(Date.now() + budgetMs())).catch((err) => {
        logger.warn("run gate: could not re-base the boot deadline at grant", {
          runId,
          error: getErrorMessage(err),
        });
      });
      return slot;
    } catch (err) {
      slot.release();
      throw err;
    }
  };

  /** Finalises a run the gate will never start, then ends its wait as a cancel would. */
  const cut = async (runId: string, signal: AbortSignal, message: string): Promise<never> => {
    await finalize(runId, message).catch((err) => {
      logger.warn("run gate: could not finalise a run it cut", {
        runId,
        error: getErrorMessage(err),
      });
    });
    abort(runId);
    throw signal.aborted ? signal.reason : new Error(message);
  };

  return {
    async acquire(runId, signal) {
      if (signal.aborted) throw signal.reason;
      if (sealed) return cut(runId, signal, PLATFORM_STOPPED_RUN_ERROR);
      const { active, waiting: queued, max } = gate.stats();
      if (!closed && queued === 0 && active < max) {
        return granted(runId, await gate.acquire(signal));
      }

      const boundMs = budgetMs();
      // Past the gate's own bound, so the gate cuts the run before the watchdog can.
      const deadlineAt = new Date(
        Date.now() + boundMs + getEnv().RUN_STALL_THRESHOLD_SECONDS * 1000,
      );
      const expiry = new AbortController();
      const timer = setTimeout(() => expiry.abort(), boundMs);
      const wait = AbortSignal.any([signal, expiry.signal]);
      waiting.add(runId);
      const beat = startRunHeartbeat(runId, {
        intervalMs: options.beatIntervalMs,
        record: (id) => hold(id, deadlineAt),
      });
      // Every exit stops the beat and waits out its write in flight first, so no queued deadline
      // lands after the grant's re-base or the cut's finalisation. A run leaves `waiting` when it
      // is granted, or once its cut is about to finalise it: never unnamed before either.
      try {
        if (!closed) {
          const slot = await gate.acquire(wait);
          if (!closed) {
            clearTimeout(timer);
            waiting.delete(runId);
            return await granted(runId, slot, beat);
          }
          // Granted after the gate closed: hand it on, so every waiter ends up here too.
          slot.release();
        }
        return await untilAborted(wait);
      } catch (err) {
        if (expiry.signal.aborted && !signal.aborted) {
          logger.warn("run gate: no capacity within the bound — run failed", {
            runId,
            boundMs,
            closed,
          });
          await beat.stop();
          waiting.delete(runId);
          // Once the gate closed, the platform is stopping: that, not capacity, ended the wait.
          return await cut(
            runId,
            signal,
            closed ? PLATFORM_STOPPED_RUN_ERROR : RUN_CAPACITY_TIMEOUT_ERROR,
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
        await beat.stop();
        waiting.delete(runId);
      }
    },
    async reacquire(signal) {
      if (signal.aborted) throw signal.reason;
      if (!closed) {
        const slot = await gate.acquire(signal, { priority: true });
        if (!closed) return slot;
        slot.release();
      }
      return untilAborted(signal);
    },
    close() {
      closed = true;
    },
    seal() {
      closed = true;
      sealed = true;
      return [...waiting];
    },
    stats() {
      const { active, waiting: queued, highWaterMark, max } = gate.stats();
      return { active, waiting: queued, highWaterMark, max };
    },
    queuedRuns: () => [...waiting],
  };
}

/** A run loop's hold on the gate, given back while the run waits on the runs it launched. */
export interface RunSeat {
  /**
   * Runs `work` without the slot: given back when the first of concurrent waits starts, taken
   * back ahead of the queue when the last ends, before this resolves. A run stopping meanwhile
   * takes none back.
   */
  whileWaiting<T>(work: () => Promise<T>): Promise<T>;
  /** Gives the slot back for good. Idempotent. */
  release(): void;
}

/** Exported for tests; the process seats its runs through {@link acquireRunSeat}. */
export function createRunSeat(
  gate: Pick<RunGate, "reacquire">,
  slot: ConcurrencySlot,
  signal: AbortSignal,
): RunSeat {
  let held: ConcurrencySlot | null = slot;
  let waits = 0;
  let released = false;
  // The take-back in flight: a wait starting meanwhile cancels it, and a slot it still gets is
  // handed on.
  let regain: AbortController | null = null;
  return {
    async whileWaiting(work) {
      waits += 1;
      if (waits === 1) {
        regain?.abort();
        regain = null;
        held?.release();
        held = null;
      }
      try {
        return await work();
      } finally {
        waits -= 1;
        if (waits === 0 && !released) {
          const controller = new AbortController();
          regain = controller;
          try {
            const taken = await gate.reacquire(AbortSignal.any([signal, controller.signal]));
            if (regain === controller && !released) {
              held = taken;
              regain = null;
            } else taken.release();
          } catch {
            // The run stops, or a newer wait took the take-back over.
          }
        }
      }
    },
    release() {
      released = true;
      regain?.abort();
      held?.release();
      held = null;
    },
  };
}

const runGate = createRunGate({ max: () => getEnv().RUN_LOOP_MAX_CONCURRENCY });

/** The run's seat once the gate grants it a slot ({@link RunGate.acquire}). */
export async function acquireRunSeat(runId: string, signal: AbortSignal): Promise<RunSeat> {
  return createRunSeat(runGate, await runGate.acquire(runId, signal), signal);
}

/** First step of the shutdown: no run starts once the process is stopping. */
export function closeRunGate(): void {
  runGate.close();
}

/**
 * The runs waiting at the gate, for the platform stop to finalise; from then on a run reaching
 * the gate is finalised at once instead of queueing where no one would.
 */
export function sealRunGate(): string[] {
  return runGate.seal();
}

/** The runs waiting at the gate now, oldest first; nothing is sealed. */
export function runsWaitingAtRunGate(): string[] {
  return runGate.queuedRuns();
}

export function runGateStats(): RunGateStats {
  return runGate.stats();
}
