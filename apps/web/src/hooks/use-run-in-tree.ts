// SPDX-License-Identifier: Apache-2.0

/** A run in its tree: what is above and below it, off the tree's one read (`use-run-tree.ts`). */

import { useMemo } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { summarizeSubRuns } from "../components/run-cost";
import { isInFlight } from "../lib/run-timeline";
import { runAncestors } from "../lib/run-tree";
import { runLaunches, type RunLaunches } from "../lib/run-transcript-facts";
import { useMcpRuns } from "./use-mcp-runs";
import { useRunAgentName } from "./use-run-agent-name";
import { useRunOfOrg } from "./use-run-of-org";
import { runsBelow, useRunTree, type RunsBelow } from "./use-run-tree";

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
const useTreeOf = (run: LaunchingRun | undefined, enabled: boolean) =>
  useRunTree(run ? (run.root_run_id ?? run.id) : "", { enabled });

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
export function useRunInTree(
  run: EnrichedRun | undefined,
  launches: RunLaunches | null,
): RunInTree | undefined {
  const tree = useTreeOf(run, !!run && (expectsBelow(run, launches) || !rowNamesAncestors(run)));
  const below =
    run && runsBelow(tree, run, { expected: run.sub_runs?.total ?? 1, isUnfolded: () => true });
  const ancestors = run ? runAncestors(run, tree.data ?? []) : [];
  const rootId = run?.root_run_id ?? null;
  const rootMissing =
    rootId !== null && ancestors[0]?.id !== rootId && (below?.known || tree.isError);
  const root = useRunOfOrg(rootMissing ? rootId : null, run?.spaceId).data;
  if (!run || !below) return undefined;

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
 * What the lines of a run's transcript say of the runs it names, whatever their depth, by id: its
 * tree's rows, and those it launched through MCP. The agents are named as far as another surface
 * read them.
 */
export function useLaunchedRunFacts(
  run: LaunchingRun,
  entries: readonly PublicTranscriptEntry[],
): ReadonlyMap<string, RunFacts> {
  const launches = useMemo(() => runLaunches(entries), [entries]);
  const inTree = useTreeOf(run, expectsBelow(run, launches)).data ?? NO_RUNS;
  const throughMcp = useMcpRuns(run.id, launches.mcpRuns).data?.runs ?? NO_RUNS;
  const runs = useMemo(() => [...inTree, ...throughMcp], [inTree, throughMcp]);
  const agentName = useRunAgentName({
    spanning: runs.some((launched) => launched.spaceId !== run.spaceId),
    enabled: false,
  });
  return useMemo(
    () =>
      new Map(
        runs.map((launched) => [
          launched.id,
          {
            status: launched.status,
            error: launched.error,
            name: agentName(launched),
            duration: launched.duration,
            toolCalls: launched.tool_call_count,
            subRuns: launched.sub_runs,
            answered: !!launched.answered_by_run_id,
          },
        ]),
      ),
    [runs, agentName],
  );
}
