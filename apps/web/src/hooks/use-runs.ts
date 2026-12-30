// SPDX-License-Identifier: Apache-2.0

import { queryOptions, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { canReadRuns } from "@appstrate/core/permissions";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { client } from "../api/client";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { useRowSpaceGrants } from "./use-permissions";
import { paginatedRunsKeys, runKeys } from "../lib/query-keys";
import { scopeHeader } from "../lib/scoping-headers";
import type { EnrichedRun, ListEnvelope } from "@appstrate/shared-types";
import type { RunListKey } from "./use-paginated-runs";

function runDetailQuery(orgId: string | null, spaceId: string | null, runId: string | undefined) {
  return queryOptions({
    // Key pinned: use-global-run-sync and run-detail patch this cache in place on SSE events.
    queryKey: runKeys.detail(orgId, spaceId, runId),
    queryFn: async (): Promise<EnrichedRun> => {
      const { data } = await client.GET("/api/runs/{id}", {
        params: { path: { id: runId! }, header: scopeHeader({ spaceId }) },
      });
      // Non-2xx throws via the client middleware, so `data` is defined here.
      return data!;
    },
  });
}

/**
 * Nothing a thread draws of a run that ended moves any more, but the answer to the question it waits
 * on. `can_message` still does, with the agent.
 */
const isSettled = (run: EnrichedRun | undefined) =>
  isTerminalRunStatus(run?.status) && (run?.status !== "input_required" || run.answered);

/**
 * `inSpace`: the run's own space, when the page is not in it (a conversation's run). `onceSettled`:
 * read for good once it is settled, where many are drawn and each run that ends has all re-read. One
 * such reader stops the others' re-reads too: never on the last run of a branch, whose `can_message`
 * is followed.
 */
export function useRun<T = EnrichedRun>(
  runId: string | undefined,
  {
    inSpace,
    onceSettled = false,
    select,
  }: { inSpace?: string; onceSettled?: boolean; select?: (run: EnrichedRun) => T } = {},
) {
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const spaceId = inSpace ?? workingSpaceId;
  const grants = useRowSpaceGrants();
  const canRead = canReadRuns((permission) => grants(inSpace, permission));
  const qc = useQueryClient();
  return useQuery({
    ...runDetailQuery(orgId, spaceId, runId),
    select,
    // A run list usually holds the row already: it names the run until the detail lands, unless the
    // list was asked for some `fields` alone. Inline runs are left out: their manifest and prompt
    // ride only on the detail ("details expired").
    placeholderData: () => {
      if (!runId) return undefined;
      const lists = qc.getQueriesData<InfiniteData<ListEnvelope<EnrichedRun>>>({
        queryKey: paginatedRunsKeys.inSpace(orgId, spaceId),
        predicate: ({ queryKey }) => !(queryKey as RunListKey)[3].fields,
      });
      for (const [, list] of lists) {
        for (const page of list?.pages ?? []) {
          const row = page.data.find((candidate) => candidate.id === runId);
          if (row && !row.package_ephemeral) return row;
        }
      }
      return undefined;
    },
    enabled: canRead && !!runId && !!spaceId,
    ...(onceSettled && {
      staleTime: ({ state }: { state: { data: EnrichedRun | undefined } }) =>
        isSettled(state.data) ? "static" : 0,
    }),
  });
}
