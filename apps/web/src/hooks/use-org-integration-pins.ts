// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrgIntegrationPinView } from "@appstrate/shared-types";
import { $api, client } from "../api/client";
import { nullOn404 } from "../api/errors";
import { orgPinRequest } from "../lib/org-pin-requests";
import { spaceHeader } from "../lib/scoping-headers";
import { invalidateIntegrationQueries } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";
import { warnSchedulesDisabled } from "./use-schedules";

/**
 * The organization's admin pin of an agent for an integration (`connection_ids: null`: none), the
 * team spaces setting their own, and the connections it may name. `null` (404) when the reader
 * reads the integration in none of their team spaces, or does not read the agent.
 */
export function useOrgIntegrationPin(integrationId: string, agentPackageId: string) {
  const scope = useOrgOnlyScope();
  const init = {
    params: { ...orgPinRequest(integrationId, agentPackageId).params, header: scope.header },
  };
  return useQuery({
    // The generated key (the answer is `null` on a 404), so the pins' path invalidation reaches it.
    queryKey: [
      ...$api.queryOptions(
        "get",
        "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
        init,
      ).queryKey,
    ],
    enabled: scope.enabled,
    queryFn: ({ signal }): Promise<OrgIntegrationPinView | null> =>
      nullOn404(async () => {
        const { data } = await client.GET(
          "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
          { ...init, signal },
        );
        return data;
      }),
  });
}

/** Removes the organization's pin of an agent: the team spaces it held fall back to their own rules. */
export function useDeleteOrgIntegrationPin(integrationId: string) {
  const qc = useQueryClient();
  const mutation = $api.useMutation(
    "delete",
    "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
    {
      onSuccess: ({ schedules_disabled_count: disabledCount }) => {
        if (disabledCount > 0) warnSchedulesDisabled(qc, disabledCount);
        void invalidateIntegrationQueries(qc);
      },
    },
  );
  return {
    isPending: mutation.isPending,
    remove: (agentPackageId: string, onSuccess: () => void) =>
      mutation.mutate(orgPinRequest(integrationId, agentPackageId), { onSuccess }),
  };
}

/**
 * Returns spaces to the organization's pin of an agent by deleting each one's own, in that space
 * (`OverridesReset` of the overrides pill).
 */
export function useResetSpacePins(integrationId: string, agentPackageId: string) {
  const qc = useQueryClient();
  const mutation = useMutation({
    // Every space answers: the schedules disabled are said, then the first refusal is toasted.
    mutationFn: async (spaceIds: readonly string[]) => {
      const results = await Promise.allSettled(
        spaceIds.map((spaceId) =>
          client.DELETE("/api/integrations/{packageId}/pins/{agentPackageId}", {
            params: { path: { packageId: integrationId, agentPackageId } },
            ...spaceHeader(spaceId),
          }),
        ),
      );
      let disabled = 0;
      for (const result of results) {
        if (result.status === "fulfilled")
          disabled += result.value.data?.schedules_disabled_count ?? 0;
      }
      if (disabled > 0) warnSchedulesDisabled(qc, disabled);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected) throw rejected.reason;
    },
    // A partial failure still changed the spaces that answered.
    onSettled: () => invalidateIntegrationQueries(qc),
  });
  return {
    isPending: mutation.isPending,
    pendingIds: mutation.isPending ? (mutation.variables ?? []) : null,
    reset: (spaceIds: readonly string[], onSuccess?: () => void) =>
      mutation.mutate(spaceIds, { onSuccess }),
  };
}
