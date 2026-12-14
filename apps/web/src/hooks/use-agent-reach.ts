// SPDX-License-Identifier: Apache-2.0

import { canReadRuns } from "@appstrate/core/permissions";
import { usePermissions } from "./use-permissions";
import { useAdmittingSpaces, useSpansSpaces } from "./use-spans-spaces";
import { useSpacesFor } from "./use-space-action";

/** Its first tab: a runner without `agents:read` who reads runs lands on Runs. */
export function useAgentReach(readSpaceIds?: readonly string[]) {
  const { can } = usePermissions();
  const spanning = useSpansSpaces();
  const runSpaces = useAdmittingSpaces("runs");
  const agentReach = useSpacesFor({ permission: "agents:read" }, readSpaceIds);
  const readsRuns = spanning ? runSpaces.length > 0 : canReadRuns(can);
  const fullRead = agentReach.offered;
  const defaultTab: "runs" | "overview" = !fullRead && readsRuns ? "runs" : "overview";
  return { readsRuns, fullRead, defaultTab };
}
