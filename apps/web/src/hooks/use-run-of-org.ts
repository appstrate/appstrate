// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { $api, type components } from "../api/client";
import { runKeys } from "../lib/query-keys";
import { useCurrentOrgId } from "./use-scope";

type Run = components["schemas"]["Run"];

/**
 * The run `runId` (`null`: no read) by the organization's route, which serves one of any space:
 * what names and links a run no row at hand names. `spaceId`: where it most likely is.
 */
export function useRunOfOrg(runId: string | null, spaceId: string | undefined) {
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/{id}",
    { params: { path: { orgId: orgId ?? "", id: runId ?? "" } } },
    {
      enabled: !!orgId && !!runId,
      // Its number and address never change: read once, or taken from its page just left.
      staleTime: Infinity,
      initialData: () =>
        runId ? qc.getQueryData<Run>(runKeys.detail(orgId, spaceId, runId)) : undefined,
    },
  );
}
