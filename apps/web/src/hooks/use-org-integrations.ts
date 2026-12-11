// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { OrgIntegrationDefaultView, OrgIntegrationPinView } from "@appstrate/shared-types";
import { $api, client } from "../api/client";
import { nullOn404 } from "../api/errors";
import {
  orgDefaultRead,
  orgIntegrationRequest,
  orgPinRead,
  orgPinRequest,
} from "../lib/org-integration-requests";
import { spacesResetBody, type OverridesReset } from "../lib/setting-level";
import { ORG_DEFAULT, ORG_PIN, settleGovernanceWrite } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";

type OrgHeader = ReturnType<typeof useOrgOnlyScope>["header"];

/** The read of {@link useOrgIntegrationPin}, for a caller reading several agents' at once. */
export function orgPinQuery(integrationId: string, agentPackageId: string, header: OrgHeader) {
  const init = orgPinRead(integrationId, agentPackageId, header);
  return {
    // The generated key (the answer is `null` on a 404), so the pins' path invalidation reaches it.
    queryKey: [...$api.queryOptions("get", ORG_PIN, init).queryKey],
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<OrgIntegrationPinView | null> =>
      nullOn404(async () => (await client.GET(ORG_PIN, { ...init, signal })).data),
  };
}

/**
 * The organization's admin pin of an agent for an integration (`connection_ids: null`: none), the
 * team spaces setting their own, and the connections it may name. `null` (404) when the reader
 * reads the integration in none of their team spaces, or does not read the agent.
 */
export function useOrgIntegrationPin(integrationId: string, agentPackageId: string) {
  const scope = useOrgOnlyScope();
  return useQuery({
    ...orgPinQuery(integrationId, agentPackageId, scope.header),
    enabled: scope.enabled,
  });
}

/**
 * The organization's default of an integration (`connection_ids: null`: none), the team spaces
 * setting their own, and the connections it may name. `null` (404) when the reader reads the
 * integration in none of their team spaces.
 */
export function useOrgIntegrationDefault(integrationId: string, enabled = true) {
  const scope = useOrgOnlyScope();
  const init = orgDefaultRead(integrationId, scope.header);
  return useQuery({
    queryKey: [...$api.queryOptions("get", ORG_DEFAULT, init).queryKey],
    enabled: enabled && scope.enabled,
    queryFn: ({ signal }): Promise<OrgIntegrationDefaultView | null> =>
      nullOn404(async () => (await client.GET(ORG_DEFAULT, { ...init, signal })).data),
  });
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
    onSuccess: (answer) => settleGovernanceWrite(qc, answer, readKey),
  });
  return {
    pendingIds: mutation.isPending ? (mutation.variables ?? []) : null,
    reset: (spaceIds, onSuccess) => mutation.mutate(spaceIds, { onSuccess }),
  };
}

/** Returns spaces to the organization's pin of an agent: `POST …/pins/{agentPackageId}/reset`. */
export function useResetOrgPinSpaces(integrationId: string, agentPackageId: string) {
  const { header } = useOrgOnlyScope();
  return useSpacesReset(
    $api.queryOptions("get", ORG_PIN, orgPinRead(integrationId, agentPackageId, header)).queryKey,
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
    $api.queryOptions("get", ORG_DEFAULT, orgDefaultRead(integrationId, header)).queryKey,
    async (spaceIds) =>
      (
        await client.POST("/api/org-integrations/{scope}/{name}/default/reset", {
          ...orgIntegrationRequest(integrationId),
          body: spacesResetBody(spaceIds),
        })
      ).data!,
  );
}
