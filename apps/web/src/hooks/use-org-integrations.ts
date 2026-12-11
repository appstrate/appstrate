// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { OrgIntegrationDefaultView, OrgIntegrationPinView } from "@appstrate/shared-types";
import { $api, client } from "../api/client";
import { nullOn404 } from "../api/errors";
import { orgIntegrationRequest, orgPinRequest } from "../lib/org-integration-requests";
import { spacesResetBody } from "../lib/setting-level";
import type { OverridesReset } from "../components/settings/overrides-pill";
import { invalidateIntegrationQueries } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";
import { warnSchedulesDisabled } from "./use-schedules";

const PIN = "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}";
const DEFAULT = "/api/org-integrations/{scope}/{name}/default";

/**
 * The organization's admin pin of an agent for an integration (`connection_ids: null`: none), the
 * team spaces setting their own, and the connections it may name. `null` (404) when the reader
 * reads the integration in none of their team spaces, or does not read the agent.
 */
export function useOrgIntegrationPin(integrationId: string, agentPackageId: string) {
  const scope = useOrgOnlyScope();
  const init = pinInit(integrationId, agentPackageId, scope.header);
  return useQuery({
    // The generated key (the answer is `null` on a 404), so the pins' path invalidation reaches it.
    queryKey: [...$api.queryOptions("get", PIN, init).queryKey],
    enabled: scope.enabled,
    queryFn: ({ signal }): Promise<OrgIntegrationPinView | null> =>
      nullOn404(async () => (await client.GET(PIN, { ...init, signal })).data),
  });
}

type OrgHeader = ReturnType<typeof useOrgOnlyScope>["header"];

function pinInit(integrationId: string, agentPackageId: string, header: OrgHeader) {
  return { params: { ...orgPinRequest(integrationId, agentPackageId).params, header } };
}

function defaultInit(integrationId: string, header: OrgHeader) {
  return { params: { ...orgIntegrationRequest(integrationId).params, header } };
}

/**
 * The organization's default of an integration (`connection_ids: null`: none), the team spaces
 * setting their own, and the connections it may name. `null` (404) when the reader reads the
 * integration in none of their team spaces.
 */
export function useOrgIntegrationDefault(integrationId: string, enabled = true) {
  const scope = useOrgOnlyScope();
  const init = defaultInit(integrationId, scope.header);
  return useQuery({
    queryKey: [...$api.queryOptions("get", DEFAULT, init).queryKey],
    enabled: enabled && scope.enabled,
    queryFn: ({ signal }): Promise<OrgIntegrationDefaultView | null> =>
      nullOn404(async () => (await client.GET(DEFAULT, { ...init, signal })).data),
  });
}

/** Removes the organization's pin of an agent: the team spaces it held fall back to their own rules. */
export function useDeleteOrgIntegrationPin(integrationId: string) {
  const qc = useQueryClient();
  const mutation = $api.useMutation("delete", PIN, {
    onSuccess: ({ schedules_disabled_count: disabledCount }) => {
      if (disabledCount > 0) warnSchedulesDisabled(qc, disabledCount);
      void invalidateIntegrationQueries(qc);
    },
  });
  return {
    isPending: mutation.isPending,
    remove: (agentPackageId: string, onSuccess: () => void) =>
      mutation.mutate(orgPinRequest(integrationId, agentPackageId), { onSuccess }),
  };
}

/**
 * Returns spaces to the organization's value through `post`, one request (whole or nothing), and
 * says how many schedules the spaces' own removed floors disabled. The answer is the
 * organization's read (`readKey`), written into its cache; the other reads it changed are
 * refreshed.
 */
function useSpacesReset<View>(
  readKey: QueryKey,
  post: (spaceIds: readonly string[]) => Promise<View & { schedules_disabled_count: number }>,
): OverridesReset {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: post,
    onSuccess: ({ schedules_disabled_count: disabledCount, ...view }) => {
      if (disabledCount > 0) warnSchedulesDisabled(qc, disabledCount);
      qc.setQueryData(readKey, view);
      return invalidateIntegrationQueries(qc, readKey);
    },
  });
  return {
    isPending: mutation.isPending,
    pendingIds: mutation.isPending ? (mutation.variables ?? []) : null,
    reset: (spaceIds, onSuccess) => mutation.mutate(spaceIds, { onSuccess }),
  };
}

/** Returns spaces to the organization's pin of an agent: `POST …/pins/{agentPackageId}/reset`. */
export function useResetOrgPinSpaces(integrationId: string, agentPackageId: string) {
  const { header } = useOrgOnlyScope();
  return useSpacesReset(
    $api.queryOptions("get", PIN, pinInit(integrationId, agentPackageId, header)).queryKey,
    async (spaceIds) =>
      (
        await client.POST("/api/org-integrations/{scope}/{name}/pins/{agentPackageId}/reset", {
          ...orgPinRequest(integrationId, agentPackageId),
          body: spacesResetBody(spaceIds),
        })
      ).data!,
  );
}

/** Returns spaces to the organization's default: `POST …/default/reset`. */
export function useResetOrgDefaultSpaces(integrationId: string) {
  const { header } = useOrgOnlyScope();
  return useSpacesReset(
    $api.queryOptions("get", DEFAULT, defaultInit(integrationId, header)).queryKey,
    async (spaceIds) =>
      (
        await client.POST("/api/org-integrations/{scope}/{name}/default/reset", {
          ...orgIntegrationRequest(integrationId),
          body: spacesResetBody(spaceIds),
        })
      ).data!,
  );
}
