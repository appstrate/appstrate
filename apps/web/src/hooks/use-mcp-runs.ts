// SPDX-License-Identifier: Apache-2.0

import { $api } from "../api/client";
import { RUN_TREE_FIELDS, type TreeRun } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** The route's largest page. */
export const MCP_RUNS_LIMIT = 100;

/**
 * The runs `runId` launched that are roots: by calling the Appstrate MCP server, in any space, and,
 * once its tree lost its root, by the platform's own `start_run` too. `launched`: the ones its
 * transcript records as MCP launches (none: no read; `null`: it cannot say).
 */
export function useMcpRuns(runId: string, launched: readonly string[] | null) {
  const orgId = useCurrentOrgId();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    {
      params: {
        path: { orgId: orgId ?? "" },
        query: {
          origin_run_id: runId,
          level: "root",
          limit: MCP_RUNS_LIMIT,
          fields: RUN_TREE_FIELDS.join(","),
        },
      },
    },
    {
      enabled: !!orgId && launched?.length !== 0,
      // The list schema types a row as optional-keyed; every field `TreeRun` holds is asked for.
      select: ({ data, total }) => ({ runs: data as TreeRun[], total }),
    },
  );
}
