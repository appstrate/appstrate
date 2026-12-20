// SPDX-License-Identifier: Apache-2.0

/**
 * How the sidecar stops on its own: one termination path (drain, tear down, exit) shared by
 * SIGTERM, the lifetime deadline the platform gave it at launch, and a connect run whose result
 * was read. The deadline is a timer armed once at boot from the launch value — never a wall-clock
 * time, never a value received later — so a sidecar whose platform is gone still exits, and an
 * exited sidecar is what the platform's orphan sweep reclaims.
 */

import { logger } from "./logger.ts";

/** Why the sidecar is stopping, as its one log line names it. */
type TerminationReason = "sigterm" | "lifetime" | "connect_result_read";

interface TerminationSteps {
  /** Hand the platform what it is owed (the call journal) before anything stops. */
  drain?: () => Promise<void>;
  /** Stop what the sidecar started: runners, egress listeners. */
  teardown?: () => Promise<void>;
  /** Ends the process. */
  exit: (code: number) => void;
  /** Bound on drain + teardown together; past it the process exits anyway. */
  timeoutMs?: number;
}

/** How long drain and teardown may take before the sidecar exits regardless. */
const TERMINATION_TIMEOUT_MS = 10_000;

/** After a connect result has been read once, how long the sidecar stays up before it exits. */
export const CONNECT_RESULT_EXIT_DELAY_MS = 5_000;

/**
 * The sidecar's one way to stop. The first call runs drain then teardown (each failure logged
 * and passed over) and exits 0; every later call returns the same promise.
 */
export function createTermination(
  steps: TerminationSteps,
): (reason: TerminationReason) => Promise<void> {
  let stopping: Promise<void> | null = null;
  return (reason) => {
    stopping ??= (async () => {
      const work = (async () => {
        for (const [name, step] of [
          ["drain", steps.drain],
          ["teardown", steps.teardown],
        ] as const) {
          if (!step) continue;
          await step().catch((err: unknown) =>
            logger.warn("Sidecar stop step failed", {
              reason,
              step: name,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, steps.timeoutMs ?? TERMINATION_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      steps.exit(0);
    })();
    return stopping;
  };
}

/** A one-shot timer; returns its cancel. Injectable so tests drive time. */
export type ScheduleFn = (fn: () => void, ms: number) => () => void;

/** The longest delay one `setTimeout` holds; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** `setTimeout`, chained past its 24.8-day ceiling. */
export const scheduleTimeout: ScheduleFn = (fn, ms) => {
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number) => {
    timer = setTimeout(
      remaining > MAX_TIMER_MS ? () => arm(remaining - MAX_TIMER_MS) : fn,
      Math.min(remaining, MAX_TIMER_MS),
    );
  };
  arm(ms);
  return () => clearTimeout(timer);
};

/**
 * Arm the lifetime deadline: `seconds` after this call, log one line and terminate. No deadline
 * when `seconds` is absent. Returns the cancel (tests); the sidecar never cancels it.
 */
export function armLifetimeDeadline(
  seconds: number | undefined,
  terminate: (reason: TerminationReason) => Promise<void>,
  schedule: ScheduleFn = scheduleTimeout,
): (() => void) | null {
  if (seconds === undefined) return null;
  return schedule(() => {
    logger.warn("Sidecar reached its lifetime, stopping", { maxLifetimeSeconds: seconds });
    void terminate("lifetime");
  }, seconds * 1000);
}

interface Stoppable {
  shutdown(): Promise<void>;
}

/**
 * The teardown of the integration boot, valid from before the boot starts: until the boot
 * returns it shuts down the runtime adapter once it is prepared (which stops every runner started
 * so far); once the boot has returned, the boot's own shutdown (clients, adapter, listeners).
 */
export function createBootTeardown(): {
  adapterPrepared(adapter: Stoppable): void;
  booted(result: Stoppable): void;
  teardown(): Promise<void>;
} {
  let adapter: Stoppable | undefined;
  let result: Stoppable | undefined;
  return {
    adapterPrepared: (prepared) => void (adapter = prepared),
    booted: (returned) => void (result = returned),
    teardown: async () => {
      if (result) return result.shutdown();
      await adapter?.shutdown();
    },
  };
}
