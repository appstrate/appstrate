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
  "origin_chat_session_id",
  "root_run_id",
  "previous_response_id",
  "previous_run",
  "answered",
  "conversation_id",
  "message_session_id",
  "packageId",
  "spaceId",
  "agent_name",
  "package_ephemeral",
  "runNumber",
  "runOrigin",
  "status",
  "error",
  "message_field",
  "of_assistant",
  "unread",
  "metadata",
  "started_at",
  "completed_at",
  "duration",
  "cost",
  "cost_pricing_status",
  "tool_call_count",
  "file_counts",
  "sub_runs",
] as const satisfies readonly (keyof EnrichedRun)[];

export type TreeRun = Pick<EnrichedRun, (typeof RUN_TREE_FIELDS)[number]>;

/** Every run the reader may read of one tree or one conversation, whatever its space, page after page. */
export function readOrgRuns<T extends Pick<EnrichedRun, "id">>(
  orgId: string | null,
  among: { root_run_id: string } | { conversation_id: string },
  fields: readonly (keyof T & keyof EnrichedRun)[],
  signal: AbortSignal,
): Promise<T[]> {
  const path = { orgId: orgId ?? "" };
  const query = { ...among, limit: PAGE_SIZE, fields: fields.join(",") };
  return readAllPages(async (startingAfter) => {
    const { data } = await client.GET("/api/orgs/{orgId}/runs", {
      params: { path, query: { ...query, startingAfter } },
      signal,
    });
    // The list schema types a row as optional-keyed; every field `T` holds is asked for.
    return { data: data!.data as T[], hasMore: data!.hasMore };
  });
}

/** Exported for its test. */
export function runTreeQuery(orgId: string | null, rootId: string) {
  return queryOptions({
    queryKey: runTreeKeys.of(orgId, rootId),
    queryFn: ({ signal }) =>
      readOrgRuns<TreeRun>(orgId, { root_run_id: rootId }, RUN_TREE_FIELDS, signal),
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

/** What a screen shows under a run: its rows, or what stands for them until they are read. */
export interface RunsBelow {
  rows: UnfoldedRow<TreeRun>[];
  /** Rows to hold while they load. */
  loading: number;
  failure?: { error: unknown; retry: () => void };
}

/** They are read at once whatever their number: a few rows stand for them. */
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
  const unread = { known: false, rows: [] };
  if (tree?.isError) {
    const failure = { error: tree.error, retry: () => void tree.refetch() };
    return { ...unread, loading: 0, failure };
  }
  const waiting = tree && (!tree.data || tree.isFetching);
  return { ...unread, loading: waiting ? Math.min(expected, MAX_LOADING_ROWS) : 0 };
}
