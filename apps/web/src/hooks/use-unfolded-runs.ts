// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { toggleValue } from "../lib/toggle-value";
import { runsBelow, useRunTrees, type RunsBelow } from "./use-run-tree";

export interface RunUnfolding {
  /** A listed run has sub-runs: every row keeps the room of the button that unfolds one. */
  gutter: boolean;
  isUnfolded: (runId: string) => boolean;
  toggle: (runId: string) => void;
  below: (root: EnrichedRun) => RunsBelow;
}

const NONE: string[] = [];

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
    below: (root) =>
      runsBelow(trees[open.indexOf(root)], root.id, {
        expected: root.sub_runs?.total ?? 0,
        isUnfolded,
      }),
  };
}
