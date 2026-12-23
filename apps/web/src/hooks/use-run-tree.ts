// SPDX-License-Identifier: Apache-2.0

import { queryOptions, useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { readAllPages } from "@appstrate/ui/keyset-paging";
import { client } from "../api/client";
import { runTreeKeys } from "../lib/query-keys";
import { buildRunTree, unfoldedRows, type UnfoldedRow } from "../lib/run-tree";
import { useCurrentOrgId } from "./use-scope";

/** The route's largest page. */
const PAGE_SIZE = 100;

/** What the screens draw of a run a run launched; the rest (its input, its result) stays off the wire. */
export const RUN_TREE_FIELDS = [
  "id",
  "origin_run_id",
  "origin_run",
  "root_run_id",
  "previous_response_id",
  "previous_run",
  "conversation_id",
  "packageId",
  "spaceId",
  "agent_name",
  "package_ephemeral",
  "runNumber",
  "runOrigin",
  "status",
  "unread",
  "metadata",
  "started_at",
  "completed_at",
  "duration",
  "cost",
  "cost_pricing_status",
  "tool_call_count",
  "sub_runs",
] as const satisfies readonly (keyof EnrichedRun)[];

export type TreeRun = Pick<EnrichedRun, (typeof RUN_TREE_FIELDS)[number]>;

/** Exported for its test. */
export function runTreeQuery(orgId: string | null, rootId: string) {
  const path = { orgId: orgId ?? "" };
  const query = { root_run_id: rootId, limit: PAGE_SIZE, fields: RUN_TREE_FIELDS.join(",") };
  return queryOptions({
    queryKey: runTreeKeys.of(orgId, rootId),
    queryFn: ({ signal }) =>
      readAllPages(async (startingAfter) => {
        const { data } = await client.GET("/api/orgs/{orgId}/runs", {
          params: { path, query: { ...query, startingAfter } },
          signal,
        });
        // The list schema types a row as optional-keyed; every field `TreeRun` holds is asked for.
        return { data: data!.data as TreeRun[], hasMore: data!.hasMore };
      }),
  });
}

/**
 * Every sub-run of the root `rootId`, at every depth, in one cache entry whatever screen asks. The
 * rows are flat: `buildRunTree` (`lib/run-tree.ts`) nests them under the root or a run inside.
 */
export function useRunTree(rootId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const orgId = useCurrentOrgId();
  return useQuery({ ...runTreeQuery(orgId, rootId), enabled: enabled && !!orgId });
}

/** {@link useRunTree} for several roots, in their order. */
export function useRunTrees(rootIds: readonly string[]) {
  const orgId = useCurrentOrgId();
  return useQueries({
    queries: rootIds.map((rootId) => ({ ...runTreeQuery(orgId, rootId), enabled: !!orgId })),
  });
}

/** What a screen shows under a run: its rows, or what stands for them. */
export interface RunsBelow {
  rows: UnfoldedRow<TreeRun>[];
  /** Rows to hold while the tree loads. */
  loading: number;
  failure?: { error: unknown; retry: () => void };
}

/** A tree is read at once whatever its size: a few rows stand for it. */
const MAX_LOADING_ROWS = 3;

/**
 * What `tree` (`undefined`: not asked for) puts under the run `top`; `expected`: how many runs.
 * `known`: the tree's rows say it, `top` being its root or one of them.
 */
export function runsBelow(
  tree:
    | Pick<UseQueryResult<TreeRun[]>, "data" | "isError" | "isFetching" | "error" | "refetch">
    | undefined,
  top: Pick<EnrichedRun, "id" | "root_run_id">,
  { expected, isUnfolded }: { expected: number; isUnfolded: (runId: string) => boolean },
): RunsBelow & { known: boolean } {
  const nodes = tree?.data && buildRunTree(tree.data, top);
  if (nodes) return { known: true, rows: unfoldedRows(nodes, isUnfolded, [top.id]), loading: 0 };
  if (tree?.isError) {
    return {
      known: false,
      rows: [],
      loading: 0,
      failure: { error: tree.error, retry: () => void tree.refetch() },
    };
  }
  const waiting = tree && (!tree.data || tree.isFetching);
  return { known: false, rows: [], loading: waiting ? Math.min(expected, MAX_LOADING_ROWS) : 0 };
}
