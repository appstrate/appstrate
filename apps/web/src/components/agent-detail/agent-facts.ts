// SPDX-License-Identifier: Apache-2.0

import type { AgentDetail } from "@appstrate/shared-types";
import type { PackageFacts } from "../package-detail/package-detail-bar";

export function agentFacts(packageId: string, detail: AgentDetail): PackageFacts {
  return {
    id: packageId,
    displayName: detail.display_name ?? packageId,
    type: "agent",
    source: detail.source,
    homeSpaceId: detail.home_space_id ?? null,
    spaceIds: detail.space_ids,
    icon: detail.icon,
    color: detail.color,
  };
}
