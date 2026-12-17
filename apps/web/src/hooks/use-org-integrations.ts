// SPDX-License-Identifier: Apache-2.0

import { useQuery, type QueryKey } from "@tanstack/react-query";
import type { OrgIntegrationDefaultView, OrgIntegrationPinView } from "@appstrate/shared-types";
import { $api, client, type paths } from "../api/client";
import { nullOn404 } from "../api/errors";
import {
  orgDefaultRead,
  orgIntegrationRequest,
  orgPinRead,
  orgPinRequest,
} from "../lib/org-integration-requests";
import { spacesResetBody, type OverridesReset } from "../lib/setting-level";
import { splitPackageRef } from "../lib/package-paths";
import { ORG_DEFAULT, ORG_PIN, settleGovernanceWrite, TOOL_SPACE_BLOCKS } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";
import { useSpacesReset } from "./use-spaces-reset";

/**
 * The organization's admin pin of an agent for an integration (`connection_ids: null`: none), the
 * team spaces setting their own, and the connections it may name. `null` (404) when the reader
 * reads the integration in none of their team spaces, or does not read the agent.
 */
export function useOrgIntegrationPin(integrationId: string, agentPackageId: string) {
  const scope = useOrgOnlyScope();
  const init = orgPinRead(integrationId, agentPackageId, scope.header);
  return useQuery({
    // The generated key (the answer is `null` on a 404), so the pins' path invalidation reaches it.
    queryKey: [...$api.queryOptions("get", ORG_PIN, init).queryKey],
    enabled: scope.enabled,
    queryFn: ({ signal }): Promise<OrgIntegrationPinView | null> =>
      nullOn404(async () => (await client.GET(ORG_PIN, { ...init, signal })).data),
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

/** {@link useSpacesReset} of a governance level: its answer settles as its other writes' do. */
function useGovernanceReset<View>(
  readKey: QueryKey,
  post: (spaceIds: readonly string[]) => Promise<View & { schedules_disabled_count?: number }>,
): OverridesReset {
  return useSpacesReset(post, (qc, answer) => settleGovernanceWrite(qc, answer, readKey));
}

/** Returns spaces to the organization's pin of an agent: `POST …/pins/{agentPackageId}/reset`. */
export function useResetOrgPinSpaces(integrationId: string, agentPackageId: string) {
  const { header } = useOrgOnlyScope();
  return useGovernanceReset(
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
  return useGovernanceReset(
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

/** The tools team spaces block on their own, each with those spaces: « Tous les espaces »' read. */
export function useToolSpaceBlocks(packageId: string) {
  const { header, enabled } = useOrgOnlyScope();
  return $api.useQuery("get", TOOL_SPACE_BLOCKS, toolSpaceBlocksRead(packageId, header), {
    enabled,
    select: (view) => view.tools,
  });
}

/** The spaces blocking one tool on their own, as {@link useToolSpaceBlocks} lists them. */
export type ToolSpaceBlocks =
  paths[typeof TOOL_SPACE_BLOCKS]["get"]["responses"]["200"]["content"]["application/json"]["tools"][number]["spaces"];

function toolSpaceBlocksRead(packageId: string, header: { "X-Org-Id"?: string }) {
  return { params: { path: splitPackageRef(packageId), header } };
}

/** Lifts the named spaces' own block of `toolName`: `POST …/space-blocks/{toolName}/reset`. */
export function useResetToolSpaceBlocks(packageId: string, toolName: string) {
  const { header } = useOrgOnlyScope();
  return useGovernanceReset(
    $api.queryOptions("get", TOOL_SPACE_BLOCKS, toolSpaceBlocksRead(packageId, header)).queryKey,
    async (spaceIds) =>
      (
        await client.POST(
          "/api/org-integrations/{scope}/{name}/tool-policy/space-blocks/{toolName}/reset",
          {
            params: { path: { ...splitPackageRef(packageId), toolName } },
            body: spacesResetBody(spaceIds),
          },
        )
      ).data!,
  );
}
