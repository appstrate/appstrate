// SPDX-License-Identifier: Apache-2.0

/**
 * The tile of the agent a run executed: its `icon` and `color`.
 *
 * Unlike the name, a run snapshots no identity: `agent_name` is denormalized at
 * INSERT time, the icon is not. So the tile is read off the agents the org can
 * see, and a run whose agent is gone (FK SET NULL) or inline (a shadow package
 * no list holds) resolves to `NO_AGENT_IDENTITY` — which `PackageIcon` draws as
 * the default agent tile, never as a hole in the row.
 */

import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { useAgents } from "./use-packages";

export type RunAgentIdentity = Pick<AgentListItem, "icon" | "color">;

type AgentRun = Pick<EnrichedRun, "packageId" | "package_ephemeral">;

/** No icon, no colour: the default agent tile. */
const NO_AGENT_IDENTITY: RunAgentIdentity = { icon: null, color: null };

/** Exported pure, so the lookup can be tested without a query client. */
export function resolveRunAgentIdentity(
  run: AgentRun,
  byPackageId: ReadonlyMap<string, RunAgentIdentity>,
): RunAgentIdentity {
  if (run.package_ephemeral === true || run.packageId == null) return NO_AGENT_IDENTITY;
  return byPackageId.get(run.packageId) ?? NO_AGENT_IDENTITY;
}

/** The tiles of the agents the reader can see, by package id. */
export function useAgentIdentities(
  spanning = false,
  enabled = true,
): ReadonlyMap<string, RunAgentIdentity> {
  const { data: agents } = useAgents({ spanning, enabled });

  const byPackageId = new Map<string, RunAgentIdentity>();
  for (const agent of agents ?? []) {
    byPackageId.set(agent.id, { icon: agent.icon, color: agent.color });
  }

  return byPackageId;
}

/** Same `useAgents({ spanning })` query key as `useRunAgentName`: served from cache, not an extra request. */
export function useRunAgentIdentity(
  spanning = false,
  enabled = true,
): (run: AgentRun) => RunAgentIdentity {
  const byPackageId = useAgentIdentities(spanning, enabled);
  return (run) => resolveRunAgentIdentity(run, byPackageId);
}
