// SPDX-License-Identifier: Apache-2.0

/**
 * How the dashboard's long-lived SSE streams (the organization stream of `useGlobalRunSync`, `useChangeFeed`) stay open:
 * reconnect on a transient failure with a jittered exponential backoff, give up on a refusal the
 * server would repeat. Each stream keeps its own reading of the frames.
 */

/** A 4xx other than 429 answers the request itself: the stream reopens when its inputs change, not on a timer. */
export function isRetryableStreamStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Reconnect until aborted or refused; a throw is retried like an ended stream. */
export async function reconnectUntilRefused(
  connect: () => Promise<"refused" | "ended">,
  signal: AbortSignal,
  backoff: () => Promise<void>,
): Promise<void> {
  while (!signal.aborted) {
    const outcome = await connect().catch(() => "failed" as const);
    if (signal.aborted || outcome === "refused") return;
    await backoff();
  }
}

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

/** Waits `ms`, or less when `signal` aborts; leaves no listener behind either way. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A stream's backoff: each `wait()` doubles the delay up to 30 s, jittered so reconnections after
 * a redeploy do not stampede; `reset()` once a frame arrives (a 200 closed at once must not retry
 * at 1 req/s forever).
 */
export function streamBackoff(signal: AbortSignal, random: () => number = Math.random) {
  let attempt = 0;
  return {
    wait(): Promise<void> {
      const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) * (0.5 + random() * 0.5);
      attempt++;
      return sleepUnlessAborted(delay, signal);
    },
    reset(): void {
      attempt = 0;
    },
  };
}
