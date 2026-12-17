// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Time and stop primitives of a Pi loop: a bounded wait, the race of a loop's work against its
 * stop signal, and the deadline nudges.
 */

import { transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptStepEntry } from "./driver.ts";

/**
 * Awaits `work` for at most `ms`. `true` when it settled (fulfilled or rejected), `false` when
 * the grace ran out and the caller goes on without it. Never rejects; leaves no timer armed.
 */
export function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  const settled = work.then(
    () => true,
    () => true,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([settled, expired]).finally(() => clearTimeout(timer));
}

export interface AbortRace {
  /** `work`, rejected with the stop's reason the moment `signal` aborts. */
  race<T>(work: Promise<T>): Promise<T>;
  /** The reason a race rejects with. */
  reason(): unknown;
}

/**
 * The race of a loop's work against its stop. Armed once, before the work starts: an abort
 * landing while nothing is raced is not an unhandled rejection.
 */
export function createAbortRace(
  signal: AbortSignal | undefined,
  fallbackReason: () => unknown,
): AbortRace {
  const reason = (): unknown => signal?.reason ?? fallbackReason();
  if (!signal) return { race: (work) => work, reason };
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(reason());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  return { race: (work) => Promise.race([work, aborted]), reason };
}

// ─── Deadline nudges ─────────────────────────────────────────────────

/**
 * Fractions of a budget at which the agent is told the time it has left: 75% (still time to
 * re-plan) and 90% (time to land what is in hand). Only two, each is a turn the model reads.
 */
export const DEADLINE_NUDGE_FRACTIONS = [0.75, 0.9] as const;

/** Model-facing text of a checkpoint. Names no tool: which tools exist varies per agent. */
function nudgeText(remainingSeconds: number, timeoutSeconds: number, final: boolean): string {
  if (final) {
    return (
      `Time check: about ${remainingSeconds} seconds remain of your ${timeoutSeconds}-second budget. ` +
      "Stop starting new work — finish the step you are on and deliver your result through the " +
      "appropriate tool now. Anything not delivered before the budget ends is lost with this container."
    );
  }
  return (
    `Time check: about ${remainingSeconds} seconds remain of your ${timeoutSeconds}-second budget. ` +
    "Re-plan for the time you actually have left, not for the task you would do with unlimited time. " +
    "Drop optional exploration and keep only what is needed to deliver a result."
  );
}

interface DeadlineNudgeDeps {
  /** The budget. `<= 0` or non-finite: no nudge. */
  timeoutSeconds: number;
  /** Queues the nudge on the live session (`AgentSession.steer`, delivered at a turn boundary). */
  steer: (text: string) => Promise<unknown>;
  /** Records the nudge as a `deadline` step, before it is steered. */
  emitStep?: (step: TranscriptStepEntry) => void | Promise<void>;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

/** Runs `call`, dropping a throw or a rejection: a nudge never fails the loop. */
function fireAndForget(call: () => unknown): void {
  try {
    void Promise.resolve(call()).catch(() => {});
  } catch {
    // dropped, as above
  }
}

/**
 * Arms the deadline nudges of a loop. Returns the cancel, which also turns a timer already
 * picked up by the event loop into a no-op: no nudge reaches a settled loop.
 */
export function scheduleDeadlineNudges(deps: DeadlineNudgeDeps): () => void {
  const { timeoutSeconds, steer, emitStep } = deps;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return () => {};

  let cancelled = false;
  const timers = DEADLINE_NUDGE_FRACTIONS.map((fraction, index) => {
    const remainingSeconds = Math.round(timeoutSeconds * (1 - fraction));
    const final = index === DEADLINE_NUDGE_FRACTIONS.length - 1;
    return setTimer(
      () => {
        if (cancelled) return;
        const text = nudgeText(remainingSeconds, timeoutSeconds, final);
        // The steer is not downstream of the step: a failed write still leaves the agent warned.
        fireAndForget(() =>
          emitStep?.(
            transcriptStep("deadline", "warn", {
              message: text,
              fraction,
              remaining_seconds: remainingSeconds,
            }),
          ),
        );
        fireAndForget(() => steer(text));
      },
      timeoutSeconds * fraction * 1000,
    );
  });

  return () => {
    cancelled = true;
    for (const timer of timers) clearTimer(timer);
  };
}
