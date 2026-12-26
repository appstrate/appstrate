// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isConversationLine, runRowKey } from "../lib/run-conversation";
import { toggleValue } from "../lib/toggle-value";
import { runsBelow, useRunTrees, type RunsBelow } from "./use-run-tree";

export interface RunUnfolding {
  /** A line unfolds: every row keeps the room of the button that unfolds one. */
  gutter: boolean;
  /** Whether a line has sub-runs to unfold. */
  holds: (run: EnrichedRun) => boolean;
  /** By the row's `runRowKey`. */
  isUnfolded: (key: string) => boolean;
  toggle: (key: string) => void;
  /** The sub-runs an unfolded line shows; null for a line that is not. */
  below: (run: EnrichedRun) => RunsBelow | null;
}

/**
 * Which lines of a list are unfolded, and the sub-runs under them: one read per unfolded tree.
 * Without `roots` the list is flat: its sub-runs are lines, and nothing unfolds.
 */
export function useUnfoldedRuns(
  runs: readonly EnrichedRun[],
  { roots }: { roots: boolean },
): RunUnfolding {
  const [unfolded, setUnfolded] = useState<string[]>([]);
  const isUnfolded = (key: string) => unfolded.includes(key);
  const holds = (run: EnrichedRun) => roots && !isConversationLine(run) && run.sub_runs !== null;
  const open = runs.filter((run) => holds(run) && isUnfolded(runRowKey({ kind: "line", run })));
  const trees = useRunTrees(open.map((run) => run.id));

  return {
    gutter: runs.some(holds),
    holds,
    isUnfolded,
    toggle: (key) => setUnfolded((current) => toggleValue(current, key)),
    below: (run) => {
      const at = open.indexOf(run);
      if (at < 0) return null;
      return runsBelow(trees[at], run, {
        expected: run.sub_runs?.total ?? 0,
        isUnfolded: (id) => isUnfolded(runRowKey({ kind: "sub", run: { id } })),
      });
    },
  };
}
