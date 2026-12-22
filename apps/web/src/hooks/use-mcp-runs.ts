// SPDX-License-Identifier: Apache-2.0

import { $api } from "../api/client";
import { RUN_TREE_FIELDS, type TreeRun } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** The route's largest page. */
export const MCP_RUNS_LIMIT = 100;

/**
 * The runs `runId` launched by calling the Appstrate MCP server: roots of trees of their own, which
 * may be in another space. `launched`: how many its transcript records (none: no read; `null`: it
 * cannot say).
 */
export function useMcpRuns(runId: string, launched: number | null) {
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
      enabled: !!orgId && launched !== 0,
      // The list schema types a row as optional-keyed; every field `TreeRun` holds is asked for.
      select: ({ data, total }) => ({ runs: data as TreeRun[], total }),
    },
  );
}
