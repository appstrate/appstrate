// SPDX-License-Identifier: Apache-2.0

/**
 * `work`'s outcome, or `signal`'s reason once it aborts first. `work` is never cancelled: it goes
 * on for its other waiters, and its late rejection is handled.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
