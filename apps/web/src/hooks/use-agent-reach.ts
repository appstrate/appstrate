// SPDX-License-Identifier: Apache-2.0

import { canReadRuns } from "@appstrate/core/permissions";
import type { AgentDetail } from "@appstrate/shared-types";
import { usePermissions } from "./use-permissions";
import { useHoldsInSomeSpace } from "./use-packages";
import { useAdmittingSpaces, useSpansSpaces } from "./use-spans-spaces";

const AGENT_READ = ["agents:read"];

/**
 * Whether the reader sees what the agent is made of, and its first tab: a runner without it who
 * reads runs lands on Runs. The detail is the authority: it answers in full to `agents:read` in
 * some space where the agent is placed, whatever space it is read from (RBAC spec §6.8), and its
 * summary (`agents:run` alone there) withholds the composition, `dependencies.skills`. Before it
 * answers, `agents:read` in some space of the reader's is the guess.
 */
export function useAgentReach(detail?: Pick<AgentDetail, "dependencies">) {
  const { can } = usePermissions();
  const spanning = useSpansSpaces();
  const runSpaces = useAdmittingSpaces("runs");
  const readsSomewhere = useHoldsInSomeSpace(AGENT_READ);
  const readsRuns = spanning ? runSpaces.length > 0 : canReadRuns(can);
  const fullRead = detail ? detail.dependencies.skills !== undefined : readsSomewhere;
  const defaultTab: "runs" | "overview" = !fullRead && readsRuns ? "runs" : "overview";
  return { readsRuns, fullRead, defaultTab };
}
