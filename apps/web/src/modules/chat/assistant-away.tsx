// SPDX-License-Identifier: Apache-2.0

/**
 * What the assistant may use and start with its reader away: the integrations of its runs and its
 * schedules, changed on its agent's ordinary pages, in the reader's personal space.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Boxes, Calendar } from "lucide-react";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { DetailSectionCard } from "../../components/detail-section-card";
import { AssistantAwayRowsSkeleton } from "../../components/loading-skeletons";
import { ErrorState } from "../../components/page-states";
import { ScheduleStatusBadge } from "../../components/schedule-status-badge";
import { SettingsGroup } from "../../components/settings/setting-row";
import type { Assistant } from "../../hooks/use-assistant";
import { useCanReach, useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useIntegrationsById } from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { fetchSchedules } from "../../hooks/use-schedules";
import { useCurrentOrgId, useSheetPath, useStudioPath } from "../../hooks/use-scope";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { scheduleRest } from "../../lib/addresses";
import { describeSchedule } from "../../lib/frequency-summary";
import { scheduleKeys } from "../../lib/query-keys";
import { scheduleLabel } from "../../lib/schedule-options";
import {
  agentConfigurationHref,
  SECTION_PARAM,
  sectionHref,
} from "../../lib/settings-section-href";

export function AssistantAway({ assistant }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const grants = useRowSpaceGrants();
  const integrations = grants(assistant.spaceId, "agents:read");
  const schedules = grants(assistant.spaceId, "schedules:read");
  if (!integrations && !schedules) return null;
  return (
    <SettingsGroup as="h2" title={t("assistant.away")} description={t("assistant.awayHint")}>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {integrations && <AwayIntegrations assistant={assistant} />}
        {schedules && <AwaySchedules assistant={assistant} />}
      </div>
    </SettingsGroup>
  );
}

function AwayIntegrations({ assistant: { id, spaceId } }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const orgId = useCurrentOrgId();
  const canReach = useCanReach();
  const sheet = useSheetPath()(id);
  const { data: agent, error } = useQuery(
    packageDetailQueryOptions("agent", { orgId, spaceId }, id),
  );
  const entries = agent?.dependencies.integrations.filter(
    (entry) => entry.id !== PLATFORM_INTEGRATION_ID,
  );
  return (
    <DetailSectionCard
      as="h3"
      title={t("assistant.integrations")}
      icon={Boxes}
      bodyClassName="p-0"
      headerAction={
        agent?.home_writable && canReach(sheet)
          ? {
              label: t("assistant.integrationsEdit"),
              to: sectionHref(sheet, "definition", SECTION_PARAM, "integrations"),
            }
          : undefined
      }
    >
      {entries ? (
        <IntegrationRows entries={entries} spaceId={spaceId} />
      ) : error ? (
        <ErrorState error={error} compact />
      ) : (
        <AssistantAwayRowsSkeleton />
      )}
    </DetailSectionCard>
  );
}

function IntegrationRows({
  entries,
  spaceId,
}: {
  entries: readonly AgentIntegrationEntry[];
  spaceId: string;
}) {
  const { t } = useTranslation(["chat", "agents"]);
  const { data: details, isLoading } = useIntegrationsById(
    entries.map(({ id }) => id),
    spaceId,
  );
  const packagePage = usePackagePagePath();
  if (entries.length === 0) return <NoRow>{t("assistant.integrationsEmpty")}</NoRow>;
  if (isLoading) return <AssistantAwayRowsSkeleton />;
  const tools = ({ tools }: AgentIntegrationEntry) =>
    tools === undefined
      ? t("agents:editor.toolsDefault")
      : tools === "*"
        ? t("agents:editor.toolsAll")
        : tools.length === 0
          ? t("agents:editor.toolsNone")
          : tools.join(", ");
  return (
    <ul className="divide-border divide-y">
      {entries.map((entry) => (
        <Row
          key={entry.id}
          name={details?.find(({ id }) => id === entry.id)?.manifest.display_name ?? entry.id}
          detail={tools(entry)}
          to={packagePage("integration", entry.id, spaceId) ?? undefined}
        />
      ))}
    </ul>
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
        <AssistantAwayRowsSkeleton />
      )}
    </DetailSectionCard>
  );
}

function NoRow({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground px-4 py-6 text-center text-sm">{children}</p>;
}

function Row({
  name,
  detail,
  to,
  end,
}: {
  name: string;
  detail: string;
  to: string | undefined;
  end?: ReactNode;
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 px-4 py-2 text-sm">
      <div className="flex min-w-0 flex-1 flex-col">
        {to ? (
          <Link
            to={to}
            title={name}
            className="focus-visible:ring-ring max-w-full self-start truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2"
          >
            {name}
          </Link>
        ) : (
          <span className="truncate font-medium" title={name}>
            {name}
          </span>
        )}
        <span className="text-muted-foreground truncate text-xs" title={detail}>
          {detail}
        </span>
      </div>
      {end}
    </li>
  );
}
