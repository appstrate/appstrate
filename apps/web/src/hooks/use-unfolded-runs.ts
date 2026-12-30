// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { toggleValue } from "../lib/toggle-value";
import { runsBelow, useRunTrees, type RunsBelow } from "./use-run-tree";

export interface RunUnfolding {
  /** A line unfolds: every row keeps the room of the button that unfolds one. */
  gutter: boolean;
  /** Whether a line has sub-runs to unfold. */
  holds: (run: Pick<EnrichedRun, "sub_runs">) => boolean;
  isUnfolded: (runId: string) => boolean;
  toggle: (runId: string) => void;
  /** The sub-runs an unfolded line shows; null for a line that is not. */
  below: (run: EnrichedRun) => RunsBelow | null;
}

/**
 * Which lines of a list are unfolded, and the sub-runs under them: one read per unfolded tree.
 * Without `roots` the list is flat: its sub-runs are lines, and nothing unfolds.
 * With it, an unfolded sub-run is never a listed line too: one id per run tells the rows apart.
 */
export function useUnfoldedRuns(
  runs: readonly EnrichedRun[],
  { roots }: { roots: boolean },
): RunUnfolding {
  const [unfolded, setUnfolded] = useState<string[]>([]);
  const isUnfolded = (runId: string) => unfolded.includes(runId);
  const holds = (run: Pick<EnrichedRun, "sub_runs">) => roots && run.sub_runs !== null;
  const open = runs.filter((run) => holds(run) && isUnfolded(run.id));
  const trees = useRunTrees(open.map((run) => run.id));

  return {
    gutter: runs.some(holds),
    holds,
    isUnfolded,
    toggle: (runId) => setUnfolded((current) => toggleValue(current, runId)),
    below: (run) => {
      const at = open.indexOf(run);
      if (at < 0) return null;
      return runsBelow(trees[at], run, { expected: run.sub_runs?.total ?? 0, isUnfolded });
    },
  };
}
