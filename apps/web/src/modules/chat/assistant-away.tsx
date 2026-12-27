// SPDX-License-Identifier: Apache-2.0

/**
 * What starts the assistant with its reader away: its schedules, changed on its agent's ordinary
 * pages, in the reader's personal space.
 */

import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Calendar } from "lucide-react";
import { DetailSectionCard } from "../../components/detail-section-card";
import { AssistantRowsSkeleton } from "../../components/loading-skeletons";
import { ErrorState } from "../../components/page-states";
import { ScheduleStatusBadge } from "../../components/schedule-status-badge";
import { SettingsGroup } from "../../components/settings/setting-row";
import type { Assistant } from "../../hooks/use-assistant";
import { useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { fetchSchedules } from "../../hooks/use-schedules";
import { useCurrentOrgId, useStudioPath } from "../../hooks/use-scope";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { scheduleRest } from "../../lib/addresses";
import { describeSchedule } from "../../lib/frequency-summary";
import { scheduleKeys } from "../../lib/query-keys";
import { scheduleLabel } from "../../lib/schedule-options";
import { agentConfigurationHref } from "../../lib/settings-section-href";
import { NoRow, Row } from "./assistant-row";

export function AssistantAway({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const grants = useRowSpaceGrants();
  if (!grants(assistant.spaceId, "schedules:read")) return null;
  return (
    <SettingsGroup as="h2" title={t("assistant.away")} description={t("assistant.awayHint")}>
      <AwaySchedules assistant={assistant} />
    </SettingsGroup>
  );
}

function AwaySchedules({ assistant: { id, spaceId } }: { assistant: Assistant }) {
  const { t } = useTranslation(["chat", "agents"]);
  const orgId = useCurrentOrgId();
  const grants = useRowSpaceGrants();
  const packagePage = usePackagePagePath();
  const studio = useStudioPath();
  const reachable = useReachableSpaceLink();
  const { data: schedules, error } = useQuery({
    queryKey: scheduleKeys.listForAgent(orgId, spaceId, id),
    queryFn: () => fetchSchedules(null, id, spaceId),
  });
  const page = packagePage("agent", id, spaceId);
  return (
    <DetailSectionCard
      as="h3"
      title={t("assistant.schedules")}
      icon={Calendar}
      bodyClassName="p-0"
      headerAction={
        page && grants(spaceId, "schedules:write")
          ? { label: t("assistant.schedulesEdit"), to: agentConfigurationHref(page, "schedules") }
          : undefined
      }
    >
      {schedules ? (
        schedules.length === 0 ? (
          <NoRow>{t("assistant.schedulesEmpty")}</NoRow>
        ) : (
          <ul className="divide-border divide-y">
            {schedules.map((schedule) => (
              <Row
                key={schedule.id}
                name={scheduleLabel(schedule, t)}
                detail={describeSchedule(schedule).text}
                to={reachable(studio(scheduleRest(schedule.id)), spaceId)}
                end={schedule.enabled ? undefined : <ScheduleStatusBadge schedule={schedule} />}
              />
            ))}
          </ul>
        )
      ) : error ? (
        <ErrorState error={error} compact />
      ) : (
        <AssistantRowsSkeleton />
      )}
    </DetailSectionCard>
  );
}
