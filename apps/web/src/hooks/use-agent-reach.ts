// SPDX-License-Identifier: Apache-2.0

import { canReadRuns } from "@appstrate/core/permissions";
import { usePermissions } from "./use-permissions";
import { useAdmittingSpaces, useSpansSpaces } from "./use-spans-spaces";
import { useSpacesFor } from "./use-space-action";

/**
 * What an agent's page opens to its reader, and so the tab it opens on: its runs where a space
 * admits their list, its content (`agents:read`) where a readable placement grants it. Without
 * `agents:read` a runner launches the agent and follows its own runs, but does not see what it is
 * made of: such a reader who reads runs lands on Runs. The page and its skeleton ask the same,
 * the skeleton before the agent's placements (`readSpaceIds`) are known, which in a space changes
 * nothing (the space's own grant answers).
 */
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
