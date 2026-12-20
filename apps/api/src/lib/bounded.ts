// SPDX-License-Identifier: Apache-2.0

/**
 * `work`'s result, or `"timeout"` once `ms` have passed: the bound of a step
 * that must not hang its caller. A rejection of `work` before the bound
 * propagates. `work` itself is not cancelled; past the bound it goes on.
 */
export function bounded<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
