// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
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
] as const satisfies readonly (keyof EnrichedRun)[];

export type ChildRun = Pick<EnrichedRun, (typeof CHILD_RUN_FIELDS)[number]>;

/**
 * The runs `runId` launched (`origin_run_id`): its child runs and those its calls to the MCP
 * server launched, which may run in another space, hence the organization's list. The realtime
 * stream refreshes it (`use-global-run-sync`). `launched`: the launches the run's transcript
 * records: none, no read; `null`, it cannot say.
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
    { enabled: !!orgId && launched !== 0 },
  );
}

/** How each run `runId` launched ended, by id, off the same read ({@link useRunChildren}). */
export function useEndedChildren(
  runId: string,
  launched: number,
): ReadonlyMap<string, TerminalRunStatus> {
  const { data } = useRunChildren(runId, launched);
  return useMemo(() => {
    const ended = new Map<string, TerminalRunStatus>();
    // The list schema types a row as optional-keyed; every field `ChildRun` holds is asked for.
    for (const { id, status } of (data?.data ?? []) as ChildRun[]) {
      if (isTerminalRunStatus(status)) ended.set(id, status);
    }
    return ended;
  }, [data]);
}
