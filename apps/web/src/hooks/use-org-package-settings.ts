// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { $api, client } from "../api/client";
import type { paths } from "../api/schema";
import { splitPackageRef } from "../lib/package-paths";
import { invalidatePaths, packageKeys, type GetPath } from "../lib/query-keys";
import { spaceHeader } from "../lib/scoping-headers";
import {
  spaceBlockResetBody,
  spaceInputResetBody,
  spaceModelResetBody,
  spaceProxyResetBody,
  type OrgPackageSettings,
} from "../lib/org-package-settings";
import { useCurrentOrgId } from "./use-org";
import { useOrgOnlyScope } from "./use-org-scope";
import { packageDetailQueryOptions } from "./use-packages";

const ORG_SETTINGS = "/api/org-packages/{scope}/{name}/settings" as const;

/** The organization's own settings of a package, and the spaces that replace them. Read with `org-agents:configure` (an agent) or `org-integrations:configure` (an integration). */
export function useOrgPackageSettings(packageId: string | undefined, enabled = true) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    ORG_SETTINGS,
    { params: { path: splitPackageRef(packageId ?? ""), header: scope.header } },
    { enabled: enabled && scope.enabled && !!packageId },
  );
}

/** What a write of either level moves: the org's own read and every space read that shows what it inherits. */
const READS_OF_ORG_SETTINGS = [
  ORG_SETTINGS,
  "/api/agents/{scope}/{name}/model",
  "/api/agents/{scope}/{name}/proxy",
  "/api/integrations/{packageId}",
  "/api/integrations",
] as const satisfies readonly GetPath[];

function invalidateOrgSettingsReads(qc: QueryClient): void {
  void invalidatePaths(qc, READS_OF_ORG_SETTINGS);
  qc.invalidateQueries({ queryKey: packageKeys.family("agents") });
}

type OrgSettingsPatch =
  paths[typeof ORG_SETTINGS]["patch"]["requestBody"]["content"]["application/json"];

/** `PATCH` the organization's settings: a merge, an absent field is unchanged and `null` clears. */
export function useUpdateOrgPackageSettings(packageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: OrgSettingsPatch): Promise<OrgPackageSettings> => {
      const { data } = await client.PATCH(ORG_SETTINGS, {
        params: { path: splitPackageRef(packageId) },
        body,
      });
      return data!;
    },
    onSuccess: () => invalidateOrgSettingsReads(qc),
  });
}

/** One setting a space sets by itself, to give back to the organization. */
export type SpaceRevert =
  { kind: "model" } | { kind: "proxy" } | { kind: "input"; fieldKey: string } | { kind: "block" };

/**
 * A space goes back to what the organization sets, through the space's OWN door with that space's
 * header. An input field is the one that needs the space's own document first (the write replaces
 * it whole): read when the user acts, from the space itself.
 */
export function useRevertToOrganization(packageId: string) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  return useMutation({
    mutationFn: async ({ spaceId, revert }: { spaceId: string; revert: SpaceRevert }) => {
      const path = splitPackageRef(packageId);
      const headers = spaceHeader(spaceId);
      switch (revert.kind) {
        case "model":
          await client.PATCH("/api/agents/{scope}/{name}/model", {
            params: { path },
            body: spaceModelResetBody(),
            ...headers,
          });
          return;
        case "proxy":
          await client.PUT("/api/agents/{scope}/{name}/proxy", {
            params: { path },
            body: spaceProxyResetBody(),
            ...headers,
          });
          return;
        case "input": {
          const detail = await qc.fetchQuery({
            ...packageDetailQueryOptions("agent", { orgId, spaceId }, packageId),
            staleTime: 0,
          });
          await client.PUT("/api/agents/{scope}/{name}/input-settings", {
            params: { path },
            body: spaceInputResetBody(detail.input.own, revert.fieldKey),
            ...headers,
          });
          return;
        }
        case "block":
          await client.PATCH("/api/integrations/{packageId}/settings", {
            params: { path: { packageId } },
            body: spaceBlockResetBody(),
            ...headers,
          });
      }
    },
    onSuccess: () => invalidateOrgSettingsReads(qc),
  });
}
