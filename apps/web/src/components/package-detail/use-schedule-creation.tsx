// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { schemaHasFileFields } from "@appstrate/core/form";
import type { AgentDetail } from "@appstrate/shared-types";
import { useAgentSpaceAction } from "../../hooks/use-agent-run-space";
import { NewScheduleModal } from "../new-schedule-modal";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { deedOfAction, type SpaceDeed } from "../space-deed";

/**
 * « Planifier » on an agent: the deed (the Actions menu's, the schedules tab's empty state) and the
 * dialog it opens. A schedule is created in one space: in « Tous les espaces » the reader picks it
 * at click (the agent's home first), the agent then already read there. A schedule cannot carry a
 * file input: none is offered then.
 */
export function useScheduleCreation(packageId: string, detail: AgentDetail | undefined) {
  const { t } = useTranslation("agents");
  // Open: the space the action acts in, where the dialog reads the agent and creates the schedule.
  const [open, setOpen] = useState<{ spaceId: string } | null>(null);
  const action = useAgentSpaceAction(packageId, "schedules:write", detail?.space_ids, {
    title: t("scheduleStep.title", { name: detail?.display_name ?? packageId }),
    confirm: t("scheduleStep.confirm"),
    preselect: "owner",
    ownerSpaceId: detail?.home_space_id,
    excludedReason: t("scheduleStep.excluded"),
  });
  const deed: SpaceDeed = {
    ...deedOfAction(action, (spaceId) => setOpen({ spaceId })),
    offered: action.offered && !schemaHasFileFields(detail?.input?.schema),
  };
  const dialog = (
    <>
      {open && (
        <ReadSpaceProvider spaceId={open.spaceId}>
          <NewScheduleModal initialAgentId={packageId} onClose={() => setOpen(null)} />
        </ReadSpaceProvider>
      )}
      {action.step}
    </>
  );
  return { deed, dialog };
}
