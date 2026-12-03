// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { $api, client } from "../api/client";
import type { components, paths } from "../api/schema";
import { splitPackageRef } from "../lib/package-paths";
import { invalidatePaths, packageKeys, type GetPath } from "../lib/query-keys";
import { useOrgOnlyScope } from "./use-org-scope";

type OrgPackageSettings = components["schemas"]["OrgPackageSettings"];

const ORG_SETTINGS = "/api/org-packages/{scope}/{name}/settings" as const;

/** The organization's own settings of a package, the defaults its spaces take. Read with `org-agents:configure` (an agent) or `org-integrations:configure` (an integration). */
export function useOrgPackageSettings(packageId: string | undefined, enabled = true) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    ORG_SETTINGS,
    { params: { path: splitPackageRef(packageId ?? ""), header: scope.header } },
    { enabled: enabled && scope.enabled && !!packageId },
  );
}

/** What a write of the organization's settings moves: the org's own read and every space read that shows what it inherits. */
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
