// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { $api, client, type paths } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { useOrgScope } from "./use-org-scope";
import { usePermissions } from "./use-permissions";
import { invalidateOrgPackageSettings, invalidatePaths } from "../lib/query-keys";
import { useCurrentSpaceId } from "./use-scope";
import { scopeHeader } from "../lib/scoping-headers";

type RunSizeResponse =
  paths["/api/agents/{scope}/{name}/run-size"]["get"]["responses"][200]["content"]["application/json"];

/** A run size: the memory and CPU a run gets. */
export type RunSize = RunSizeResponse["in_force"]["value"];

/** `agents:read` alone: unlike the agent detail, `agents:run` does not open it. */
export function useAgentRunSize(packageId: string | undefined) {
  const scope = useOrgScope();
  const { can } = usePermissions();
  return $api.useQuery(
    "get",
    "/api/agents/{scope}/{name}/run-size",
    { params: { header: scope.header, path: splitPackageRef(packageId ?? "") } },
    { enabled: can("agents:read") && scope.enabled && !!packageId },
  );
}

/** Writes the agent's setting in the page's space. */
export function useSetAgentRunSize(packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async (runSize: RunSize | null) => {
      const { data } = await client.PUT("/api/agents/{scope}/{name}/run-size", {
        params: { path: splitPackageRef(packageId), header: scopeHeader({ spaceId }) },
        body: { run_size: runSize },
      });
      return data;
    },
    onSuccess: () => {
      void invalidatePaths(qc, ["/api/agents/{scope}/{name}/run-size"]);
      void invalidateOrgPackageSettings(qc);
    },
  });
}
