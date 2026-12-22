// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { $api } from "../api/client";
import { useCurrentOrgId } from "./use-scope";

/** The route's largest page. */
export const CHILD_RUNS_LIMIT = 100;

const CHILD_RUN_FIELDS = [
  "id",
  "packageId",
  "spaceId",
  "status",
  "runNumber",
  "agent_name",
  "package_ephemeral",
  "duration",
  "tool_call_count",
  "sub_runs",
] as const satisfies readonly (keyof EnrichedRun)[];

export type ChildRun = Pick<EnrichedRun, (typeof CHILD_RUN_FIELDS)[number]>;

/**
 * The runs `runId` launched: its child runs and those its calls to the MCP server launched, which
 * may run in another space, hence the organization's list. `launched`: the launches its transcript
 * records (none: no read; `null`: it cannot say).
 */
export function useRunChildren(runId: string, launched: number | null) {
  const orgId = useCurrentOrgId();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    {
      params: {
        path: { orgId: orgId ?? "" },
        query: {
          origin_run_id: runId,
          limit: CHILD_RUNS_LIMIT,
          fields: CHILD_RUN_FIELDS.join(","),
        },
      },
    },
    {
      enabled: !!orgId && launched !== 0,
      // The list schema types a row as optional-keyed; every field `ChildRun` holds is asked for.
      select: ({ data, total }) => ({ children: data as ChildRun[], total }),
    },
  );
}

/** What the Journal's line of each run `runId` launched says, by id, off the same read ({@link useRunChildren}). */
export function useRunChildrenFacts(
  runId: string,
  launched: number,
): ReadonlyMap<string, RunFacts> {
  const { data } = useRunChildren(runId, launched);
  return useMemo(
    () =>
      new Map(
        (data?.children ?? []).map((run) => [
          run.id,
          {
            status: run.status,
            duration: run.duration,
            toolCalls: run.tool_call_count,
            subRuns: run.sub_runs,
          },
        ]),
      ),
    [data],
  );
}
