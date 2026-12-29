// SPDX-License-Identifier: Apache-2.0

/** A run in its tree: what is above and below it, off the tree's one read (`use-run-tree.ts`). */

import { createContext, useMemo } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { summarizeSubRuns } from "../components/run-cost";
import { isInFlight } from "../lib/run-timeline";
import { runAncestors } from "../lib/run-tree";
import { runLaunches, type RunLaunches } from "../lib/run-transcript-facts";
import { useMcpRuns } from "./use-mcp-runs";
import { useRunAgentName } from "./use-run-agent-name";
import { useRunOfOrg } from "./use-run-of-org";
import { runsBelow, useRunTree, type RunsBelow, type TreeRun } from "./use-run-tree";

/** What a run's row says of its place in its tree. */
export type LaunchingRun = Pick<
  EnrichedRun,
  "id" | "spaceId" | "root_run_id" | "status" | "sub_runs"
>;

/** Its own row does not follow the runs it launches: while it goes, its transcript says it did. */
const expectsBelow = (run: LaunchingRun, launches: RunLaunches | null) =>
  run.sub_runs != null || (isInFlight(run) && (launches?.subRuns ?? 0) > 0);

/** Its row names its parent, but nothing above it. */
const rowNamesAncestors = (run: EnrichedRun) =>
  run.root_run_id === null || run.origin_run?.id === run.root_run_id;

/** The tree `run` is in. */
const useTreeOf = (run: LaunchingRun, enabled: boolean) =>
  useRunTree(run.root_run_id ?? run.id, { enabled });

export interface RunInTree {
  /** The run, its `sub_runs` those of the tree's rows once read: they follow it live. */
  run: EnrichedRun;
  /** Every run below it, unfolded; `null` when none is. */
  below: RunsBelow | null;
  /** From the root to its parent, as far as they are known; none for a root. */
  ancestors: RelatedRun[];
}

/**
 * `launches`: what the run's transcript says it launched; `null` when it cannot say. The tree is
 * read only when it says more than the run's own row, and the root itself only when the tree does
 * not name it: the run between them was deleted.
 */
export function useRunInTree(run: EnrichedRun, launches: RunLaunches | null): RunInTree {
  const tree = useTreeOf(run, expectsBelow(run, launches) || !rowNamesAncestors(run));
  const below = runsBelow(tree, run, {
    expected: run.sub_runs?.total ?? 1,
    isUnfolded: () => true,
  });
  const ancestors = runAncestors(run, tree.data ?? []);
  const rootId = run.root_run_id;
  const rootMissing =
    rootId !== null && ancestors[0]?.id !== rootId && (below.known || tree.isError);
  const root = useRunOfOrg(rootMissing ? rootId : null, run.spaceId).data;

  const waited = expectsBelow(run, launches) && (below.loading > 0 || below.failure !== undefined);
  return {
    run: below.known
      ? { ...run, sub_runs: summarizeSubRuns(below.rows.map((row) => row.run)) }
      : run,
    below: below.rows.length > 0 || waited ? below : null,
    ancestors: rootMissing && root ? [root, ...ancestors] : ancestors,
  };
}

const NO_RUNS: never[] = [];

/**
 * The runs a run's transcript names, whatever their depth: its tree's rows, and those it launched
 * through MCP.
 */
export function useLaunchedRuns(
  run: LaunchingRun,
  entries: readonly PublicTranscriptEntry[],
  items: readonly TranscriptItem[],
): readonly TreeRun[] {
  const launches = useMemo(() => runLaunches(entries, items), [entries, items]);
  const inTree = useTreeOf(run, expectsBelow(run, launches)).data ?? NO_RUNS;
  const throughMcp = useMcpRuns(run.id, launches.mcpRuns).data?.runs ?? NO_RUNS;
  return useMemo(() => [...inTree, ...throughMcp], [inTree, throughMcp]);
}

/**
 * What the lines of a transcript say of the runs `launched`, by id. The agents are named from the
 * list their tiles are read from, as far as a surface read it.
 */
export function useLaunchedRunFacts(launched: readonly TreeRun[]): ReadonlyMap<string, RunFacts> {
  const agentName = useRunAgentName({ spanning: true, enabled: false });
  return useMemo(
    () =>
      new Map(
        launched.map((run) => [
          run.id,
          {
            status: run.status,
            name: agentName(run),
            duration: run.duration,
            toolCalls: run.tool_call_count,
            subRuns: run.sub_runs,
            answered: run.answered,
          },
        ]),
      ),
    [launched, agentName],
  );
}

/** The rows of {@link useLaunchedRuns}, for what stands among the lines of that transcript. */
export const LaunchedRunsContext = createContext<readonly TreeRun[]>(NO_RUNS);

/**
 * The runs still going below `run`, whatever their depth, as `SubRunsPill` counts them. Asks for
 * nothing: they are those of its tree once the page read it; until then its own row counts them.
 */
export function useGoingSubRuns(run: LaunchingRun): { count: number; runs: readonly TreeRun[] } {
  const below = runsBelow(useTreeOf(run, false), run, { expected: 0, isUnfolded: () => true });
  if (!below.known) return { count: run.sub_runs?.active ?? 0, runs: NO_RUNS };
  const runs = below.rows.flatMap((row) => (isInFlight(row.run) ? [row.run] : []));
  return { count: runs.length, runs };
}
