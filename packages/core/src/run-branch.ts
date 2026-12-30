// SPDX-License-Identifier: Apache-2.0

/** Which branch of a conversation is shown. MUST stay import-free (the SPA imports it). */

/**
 * The end of the branch shown under the run `id`: of it and every run under it, the one started last.
 * `runs`: oldest first, each after the one it hangs from (`parentId`).
 */
export function branchEnd(
  runs: readonly { id: string; parentId: string | null }[],
  id: string,
): string {
  const under = new Set([id]);
  let end = id;
  for (const run of runs) {
    if (run.parentId === null || !under.has(run.parentId)) continue;
    under.add(run.id);
    end = run.id;
  }
  return end;
}
