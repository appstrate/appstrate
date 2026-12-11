// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { runRest } from "../lib/addresses";
import { useReachableSpaceLink } from "./use-can-reach";
import { useStudioPath } from "./use-scope";

type RunPageTarget = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/**
 * The run's page, entering its space when it is not the working one: none when the run has no
 * agent left to live under or its page does not open for the reader.
 */
export function useRunPageHref(run: RunPageTarget): string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  return (
    (run.packageId && linkInSpace(studio(runRest(run.packageId, run.id)), run.spaceId)) || undefined
  );
}
