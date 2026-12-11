// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { $api, client } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { orgPinRequest, spacePinResetRequests } from "../lib/org-pin-requests";
import { invalidateIntegrationQueries } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";
import { warnSchedulesDisabled } from "./use-schedules";

/**
 * The organization's admin pins of an integration (only `agentPackageId`'s when given), each with
 * the team spaces whose own pin replaces it, and the connections a pin may name.
 */
export function useOrgIntegrationPins(integrationId: string, agentPackageId?: string) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/org-integrations/{scope}/{name}/pins",
    {
      params: {
        path: splitPackageRef(integrationId),
        query: { agent_package_id: agentPackageId },
        header: scope.header,
      },
    },
    { enabled: scope.enabled },
  );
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
    ...mutation,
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
    mutationFn: (spaceIds: readonly string[]) =>
      Promise.all(
        spacePinResetRequests(integrationId, agentPackageId, spaceIds).map((request) =>
          client.DELETE("/api/integrations/{packageId}/pins/{agentPackageId}", request),
        ),
      ),
    onSuccess: (responses) => {
      const disabled = responses.reduce(
        (sum, { data }) => sum + (data?.schedules_disabled_count ?? 0),
        0,
      );
      if (disabled > 0) warnSchedulesDisabled(qc, disabled);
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
