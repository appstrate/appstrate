// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { $api } from "../api/client";
import { useCurrentOrgId } from "./use-scope";

/** The newest ones a page names; the rest is counted. */
const SHOWN_TURNS = 3;

const TURN_FIELDS = [
  "id",
  "packageId",
  "spaceId",
  "runNumber",
] as const satisfies readonly (keyof EnrichedRun)[];

/**
 * The runs that continue `run` directly, newest first, and how many there are; no read for a run the
 * API lets none continue. The organization's route, whose lists every run's event reads again
 * (`use-global-run-sync`): a turn launched while the page is open shows without polling.
 */
export function useNextTurns(
  run: Pick<EnrichedRun, "id" | "status" | "package_ephemeral" | "runOrigin">,
) {
  const orgId = useCurrentOrgId();
  const { data } = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    {
      params: {
        path: { orgId: orgId ?? "" },
        query: {
          previous_response_id: run.id,
          limit: SHOWN_TURNS,
          fields: TURN_FIELDS.join(","),
        },
      },
    },
    {
      enabled:
        !!orgId &&
        isTerminalRunStatus(run.status) &&
        !run.package_ephemeral &&
        run.runOrigin !== "remote",
    },
  );
  return {
    // The list schema types a row as optional-keyed; every field picked here is asked for.
    turns: (data?.data ?? []) as Pick<EnrichedRun, (typeof TURN_FIELDS)[number]>[],
    total: data?.total ?? 0,
  };
}
