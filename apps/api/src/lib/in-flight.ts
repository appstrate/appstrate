// SPDX-License-Identifier: Apache-2.0

/**
 * A registry of fire-and-forget promises that graceful shutdown must still
 * await: `track` registers one until it settles, `drain` awaits every tracked
 * promise (including ones registered while draining) up to a cap. A promise
 * tracked under a key can also be awaited on its own: `drain(timeoutMs, key)`.
 */
export interface InFlightRegistry {
  /** Register `promise` until it settles, under `key` when given; returns it unchanged. */
  track<T>(promise: Promise<T>, key?: string): Promise<T>;
  size(): number;
  /**
   * Await the tracked promises (only those tracked under `key` when given).
   * `pending` = promises awaited; `drained` = false when the cap fired first.
   */
  drain(timeoutMs: number, key?: string): Promise<{ pending: number; drained: boolean }>;
}

export function createInFlightRegistry(): InFlightRegistry {
  /** Each tracked promise, with the key it was tracked under (`null`: none). */
  const inFlight = new Map<Promise<unknown>, string | null>();
  const tracked = (key: string | undefined): Promise<unknown>[] =>
    [...inFlight].filter(([, k]) => key === undefined || k === key).map(([promise]) => promise);
  return {
    track(promise, key) {
      inFlight.set(promise, key ?? null);
      // Both branches: a rejected `finally` chain would be an unhandled rejection.
      const untrack = () => void inFlight.delete(promise);
      promise.then(untrack, untrack);
      return promise;
    },
    size: () => inFlight.size,
    async drain(timeoutMs, key) {
      let awaited = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      });
      try {
        for (let pending = tracked(key); pending.length > 0; pending = tracked(key)) {
          awaited += pending.length;
          const outcome = await Promise.race([
            Promise.allSettled(pending).then(() => "settled" as const),
            timeout,
          ]);
          if (outcome === "timeout") return { pending: awaited, drained: false };
        }
        return { pending: awaited, drained: true };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
