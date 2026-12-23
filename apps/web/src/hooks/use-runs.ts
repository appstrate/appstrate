// SPDX-License-Identifier: Apache-2.0

import { useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { canReadRuns } from "@appstrate/core/permissions";
import { client } from "../api/client";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { useRowSpaceGrants } from "./use-permissions";
import { paginatedRunsKeys, runKeys } from "../lib/query-keys";
import { scopeHeader } from "../lib/scoping-headers";
import type { EnrichedRun, ListEnvelope } from "@appstrate/shared-types";

/** `inSpace`: the run's own space, when the page is not in it (a conversation's run). */
export function useRun(runId: string | undefined, inSpace?: string) {
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const spaceId = inSpace ?? workingSpaceId;
  const grants = useRowSpaceGrants();
  const canRead = canReadRuns((permission) => grants(inSpace, permission));
  const qc = useQueryClient();
  return useQuery({
    // Key pinned: use-global-run-sync and run-detail patch this cache in place on SSE events.
    queryKey: runKeys.detail(orgId, spaceId, runId),
    queryFn: async (): Promise<EnrichedRun> => {
      const { data } = await client.GET("/api/runs/{id}", {
        params: { path: { id: runId! }, header: scopeHeader({ spaceId }) },
      });
      // Non-2xx throws via the client middleware, so `data` is defined here.
      return data!;
    },
    // A run list usually holds the row already: it names the run until the detail lands. Inline
    // runs are left out: their manifest and prompt ride only on the detail ("details expired").
    placeholderData: () => {
      if (!runId) return undefined;
      const lists = qc.getQueriesData<InfiniteData<ListEnvelope<EnrichedRun>>>({
        queryKey: [...paginatedRunsKeys.all, orgId, spaceId],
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
  });
}
