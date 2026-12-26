// SPDX-License-Identifier: Apache-2.0

/**
 * A counting gate over what one process does at once, one instance per share (the chat's turns, the
 * runs' loops, a run's transfers), so a burst on one surface cannot starve another.
 *
 * Its caller says what a full share does. {@link ConcurrencyGate.tryAcquire} answers `null` at once,
 * for a caller that turns it into a refusal its client backs off from.
 * {@link ConcurrencyGate.acquire} waits, first come first served, until a slot frees or the caller's
 * signal aborts. A released slot passes straight to the oldest waiter, so a caller arriving later
 * never overtakes the queue, except a `priority` one: a caller taking back a slot it gave up so that
 * the queue could run the work it waited for.
 *
 * `highWaterMark` (the most slots the gate ever held at once) is the sizing signal: a gate that
 * never passed 2 and one pinned at its cap look identical from the cap alone. Both it and the
 * refusal count are process-local and reset on restart.
 */

/** A held slot. `release()` is idempotent. */
export interface ConcurrencySlot {
  release(): void;
}

interface GateOptions {
  /** The cap, read on every acquisition so a value read from the environment is followed. */
  max: () => number;
  /**
   * Called when the held count reaches a new peak, not only when the gate is full: an operator
   * sizing the cap needs to see 5 of 6 before anyone waits or is refused. At most `max` calls
   * per process.
   */
  onPeak?: (peak: { highWaterMark: number; max: number }) => void;
}

export interface ConcurrencyGate {
  /**
   * The slot, or `null` when the gate is full. `leaveFree`: the slots it must leave to others,
   * unless nothing is held: a gate whose cap is no larger still serves it.
   */
  tryAcquire(options?: { leaveFree?: number }): ConcurrencySlot | null;
  /** The slot, once one is free; rejects with the signal's reason if it aborts first. */
  acquire(signal?: AbortSignal, options?: { priority?: boolean }): Promise<ConcurrencySlot>;
  stats(): GateStats;
  resetStats(): void;
}

type GateStats = {
  active: number;
  highWaterMark: number;
  waiting: number;
  /** The callers a full gate refused, but for those that leave slots to others. */
  rejected: number;
  max: number;
};

export function createConcurrencyGate(options: GateOptions): ConcurrencyGate {
  let active = 0;
  let highWaterMark = 0;
  let rejected = 0;
  const waiters: Array<{ grant: (slot: ConcurrencySlot) => void; priority: boolean }> = [];

  const hold = (): ConcurrencySlot => {
    active += 1;
    if (active > highWaterMark) {
      highWaterMark = active;
      options.onPeak?.({ highWaterMark, max: options.max() });
    }
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        active -= 1;
        while (waiters.length > 0 && active < options.max()) waiters.shift()!.grant(hold());
      },
    };
  };
  return {
    tryAcquire({ leaveFree = 0 } = {}) {
      const max = options.max();
      if (active < max - leaveFree || (active === 0 && max > 0)) return hold();
      if (leaveFree === 0) rejected += 1;
      return null;
    },
    acquire(signal, { priority = false } = {}) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const ahead = priority ? waiters.filter((waiter) => waiter.priority).length : waiters.length;
      if (ahead === 0 && active < options.max()) return Promise.resolve(hold());
      return new Promise<ConcurrencySlot>((resolve, reject) => {
        const onAbort = (): void => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(signal!.reason);
        };
        const waiter = {
          priority,
          grant: (slot: ConcurrencySlot): void => {
            signal?.removeEventListener("abort", onAbort);
            resolve(slot);
          },
        };
        waiters.splice(priority ? ahead : waiters.length, 0, waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    stats: () => ({
      active,
      highWaterMark,
      waiting: waiters.length,
      rejected,
      max: options.max(),
    }),
    resetStats() {
      highWaterMark = 0;
      rejected = 0;
    },
  };
}
