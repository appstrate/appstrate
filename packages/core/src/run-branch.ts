// SPDX-License-Identifier: Apache-2.0

/** Which branch of a conversation is shown. MUST stay import-free (the SPA imports it). */

/**
 * The end of the branch shown under the run `id`: of it and every run under it, the one started last.
 * `runs`: oldest first, each after the one it hangs from (`parentId`). `ends`: which of them it may
 * end on, all by default; the others still lead to those under them.
 */
export function branchEnd<R extends { id: string; parentId: string | null }>(
  runs: readonly R[],
  id: string,
  ends: (run: R) => boolean = () => true,
): string {
  const under = new Set([id]);
  let end = id;
  for (const run of runs) {
    if (run.parentId === null || !under.has(run.parentId)) continue;
    under.add(run.id);
    if (ends(run)) end = run.id;
  }
  return end;
}
