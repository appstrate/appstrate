// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { schemaHasFileFields } from "@appstrate/core/form";
import type { AgentDetail } from "@appstrate/shared-types";
import { useAgentSpaceAction } from "../../hooks/use-agent-run-space";
import { NewScheduleModal } from "../new-schedule-modal";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { currentRequestScope } from "../../lib/request-scope";
import { deedOfAction, type SpaceDeed } from "../space-deed";

/**
 * « Planifier » on an agent: the deed (the Actions menu's, the schedules tab's empty state) and the
 * dialog it opens. A schedule is created in one space: in « Tous les espaces », the page's, entered
 * with the agent already read there. A schedule cannot carry a file input: none is offered then.
 */
export function useScheduleCreation(packageId: string, detail: AgentDetail | undefined) {
  // Open: the space the action chose, where the dialog reads the agent and creates the schedule.
  const [open, setOpen] = useState<{ spaceId: string | null } | null>(null);
  const action = useAgentSpaceAction(packageId, "schedules:write", detail?.space_ids);
  const deed: SpaceDeed = {
    ...deedOfAction(action, () => setOpen({ spaceId: currentRequestScope("write").spaceId })),
    offered: action.offered && !schemaHasFileFields(detail?.input?.schema),
  };
  const dialog = open ? (
    <ReadSpaceProvider spaceId={open.spaceId}>
      <NewScheduleModal initialAgentId={packageId} onClose={() => setOpen(null)} />
    </ReadSpaceProvider>
  ) : null;
  return { deed, dialog };
}
