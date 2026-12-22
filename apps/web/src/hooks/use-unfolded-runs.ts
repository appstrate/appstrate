// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { buildRunTree, unfoldedRows } from "../lib/run-tree";
import { toggleValue } from "../lib/toggle-value";
import { useRunTrees, type TreeRun } from "./use-run-tree";

/** What an unfolded root shows under it: its rows, or what stands for them. */
interface RunsBelow {
  rows: { run: TreeRun; level: number }[];
  /** Rows to hold while the tree loads. */
  loading: number;
  failure?: { error: unknown; retry: () => void };
}

export interface RunUnfolding {
  /** A listed run has sub-runs: every row keeps the room of the button that unfolds one. */
  gutter: boolean;
  isUnfolded: (runId: string) => boolean;
  toggle: (runId: string) => void;
  below: (root: EnrichedRun) => RunsBelow;
}

const NOTHING_BELOW: RunsBelow = { rows: [], loading: 0 };
const NONE: string[] = [];
/** A tree is read at once whatever its size: a few rows stand for it. */
const MAX_LOADING_ROWS = 3;

/** Which runs of a list of roots are unfolded, and what is under them: one read per unfolded root. */
export function useUnfoldedRuns(
  roots: readonly EnrichedRun[],
  { enabled = true, initial = NONE }: { enabled?: boolean; initial?: string[] } = {},
): RunUnfolding | undefined {
  const [unfolded, setUnfolded] = useState(initial);
  const isUnfolded = (runId: string) => unfolded.includes(runId);
  const open = enabled ? roots.filter((run) => run.sub_runs != null && isUnfolded(run.id)) : [];
  const trees = useRunTrees(open.map((run) => run.id));
  if (!enabled) return undefined;

  return {
    gutter: roots.some((run) => run.sub_runs != null),
    isUnfolded,
    toggle: (runId) => setUnfolded((current) => toggleValue(current, runId)),
    below: (root) => {
      const tree = trees[open.indexOf(root)];
      if (!tree) return NOTHING_BELOW;
      if (tree.data) {
        return {
          rows: unfoldedRows(buildRunTree(tree.data, root.id), isUnfolded),
          loading: 0,
        };
      }
      if (tree.isError) {
        return {
          rows: [],
          loading: 0,
          failure: { error: tree.error, retry: () => void tree.refetch() },
        };
      }
      return { rows: [], loading: Math.min(root.sub_runs?.total ?? 0, MAX_LOADING_ROWS) };
    },
  };
}
