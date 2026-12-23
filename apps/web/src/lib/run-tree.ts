// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";

type RunTreeRow = Pick<EnrichedRun, "id" | "origin_run_id" | "started_at">;

export interface RunTreeNode<T> {
  run: T;
  children: RunTreeNode<T>[];
}

/** Launch order; a run with no start yet comes last. */
function byLaunch(a: RunTreeRow, b: RunTreeRow): number {
  if (a.started_at !== b.started_at) {
    if (a.started_at === null) return 1;
    if (b.started_at === null) return -1;
    return a.started_at < b.started_at ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * What is below the run `top`, from `rows`: every sub-run of its tree's root (`root_run_id`),
 * the root itself left out. A row whose parent is not among them hangs from the root: it was
 * launched by it, or by a run deleted since. `null` for a sub-run `rows` lack (launched since they
 * were read): they cannot say what is below it.
 */
export function buildRunTree<T extends RunTreeRow>(
  rows: readonly T[],
  top: Pick<EnrichedRun, "id" | "root_run_id">,
): RunTreeNode<T>[] | null {
  const known = new Set(rows.map((row) => row.id));
  if (top.root_run_id != null && !known.has(top.id)) return null;
  const childrenOf = new Map<string | null, T[]>();
  for (const row of rows) {
    const parent =
      row.origin_run_id !== null && known.has(row.origin_run_id) ? row.origin_run_id : null;
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(row);
    else childrenOf.set(parent, [row]);
  }
  const below = (parent: string | null): RunTreeNode<T>[] =>
    (childrenOf.get(parent) ?? []).sort(byLaunch).map((run) => ({ run, children: below(run.id) }));
  return below(top.root_run_id == null ? null : top.id);
}

export interface UnfoldedRow<T> {
  run: T;
  /** The runs above it, from the one the list hangs from; `level`: how many. */
  above: readonly string[];
  level: number;
}

/** The rows a list shows of `nodes`, those under `above`, then what hangs from each unfolded run. */
export function unfoldedRows<T extends { id: string }>(
  nodes: readonly RunTreeNode<T>[],
  isUnfolded: (runId: string) => boolean,
  above: readonly string[],
): UnfoldedRow<T>[] {
  return nodes.flatMap(({ run, children }) => [
    { run, above, level: above.length },
    ...(isUnfolded(run.id) ? unfoldedRows(children, isUnfolded, [...above, run.id]) : []),
  ]);
}

type SubRunRow = RelatedRun & Pick<EnrichedRun, "origin_run_id" | "root_run_id" | "origin_run">;

/**
 * The runs above the sub-run `run`, from the root of its tree to its parent, as far as they are
 * known: from `rows` (as {@link buildRunTree} takes them; none until they are read), and from the
 * launcher each row names. A run that was deleted is left out.
 */
export function runAncestors(run: SubRunRow, rows: readonly SubRunRow[]): RelatedRun[] {
  const rootId = run.root_run_id;
  if (rootId === null) return [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const above: RelatedRun[] = [];
  let below: SubRunRow = run;
  for (;;) {
    const parent = below.origin_run_id === null ? undefined : byId.get(below.origin_run_id);
    if (!parent) break;
    above.unshift(parent);
    below = parent;
  }
  if (below.origin_run) above.unshift(below.origin_run);
  if (above[0]?.id !== rootId) {
    // The chain is cut under the root, which its other direct sub-runs still name.
    const root = rows.find((row) => row.origin_run?.id === rootId)?.origin_run;
    if (root) above.unshift(root);
  }
  return above;
}
