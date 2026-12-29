// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import type { AgentListItem } from "@appstrate/shared-types";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";
import { packageRest } from "../lib/addresses";
import { ACROSS_SPACES, agentsKeys } from "../lib/query-keys";
import { useCurrentOrgId, useCurrentSpaceId, useStudioPath } from "./use-scope";

type AgentIdentity = Pick<AgentListItem, "display_name" | "icon" | "color">;

/** The agent as an agents list already read (the space's, or the one across spaces) holds it. */
export function useListedAgent(packageId: string | undefined): AgentListItem | undefined {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  return [spaceId, ACROSS_SPACES]
    .flatMap((space) => qc.getQueryData<AgentListItem[]>(agentsKeys.list(orgId, space)) ?? [])
    .find((listed) => listed.id === packageId);
}

/**
 * The crumb of the agent a run belongs to: its tile and its name, leading to its runs. While
 * `loading` an agent nothing names yet it is a block; one that names itself nowhere shows its id.
 */
export function useAgentCrumb(
  packageId: string,
  agent: AgentIdentity | undefined,
  loading: boolean,
): BreadcrumbEntry {
  const studio = useStudioPath();
  const waits = loading && !agent;
  return {
    label: waits ? "" : agent?.display_name || packageId,
    href: `${studio(packageRest("agent", packageId))}#runs`,
    agent: waits
      ? null
      : { id: packageId, name: agent?.display_name, icon: agent?.icon, color: agent?.color },
  };
}
