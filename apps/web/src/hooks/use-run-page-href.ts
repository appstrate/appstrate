// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runRest } from "../lib/addresses";
import { useReachableSpaceLink } from "./use-can-reach";
import { useStudioPath } from "./use-scope";

type RunPageTarget = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/**
 * A run's page, entering its space when it is not the working one: none when the run has no
 * agent left to live under or its page does not open for the reader.
 */
export function useRunPageLink(): (run: RunPageTarget) => string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  return useCallback(
    ({ id, packageId, spaceId }) =>
      (packageId && linkInSpace(studio(runRest(packageId, id)), spaceId)) || undefined,
    [linkInSpace, studio],
  );
}

export function useRunPageHref(run: RunPageTarget): string | undefined {
  return useRunPageLink()(run);
}
