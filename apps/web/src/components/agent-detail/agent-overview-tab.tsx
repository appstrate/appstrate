// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Link, useLocation, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ChartNoAxesCombined, Database, FileText, PlayCircle } from "lucide-react";
import type { AgentDetail } from "@appstrate/shared-types";
import { useSchedules } from "../../hooks/use-schedules";
import {
  useAgentLatestRunAcross,
  useAgentRunsInFlightAcross,
} from "../../hooks/use-paginated-runs";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpacesFor } from "../../hooks/use-space-action";
import { useSheetPath, useStudioPath } from "../../hooks/use-scope";
import { usePackagePagePath, useSheetOpens } from "../../hooks/use-sheet-opens";
import { useAgentMemories, useAgentPinned } from "../../hooks/use-persistence";
import { RunStatusBadge } from "../status-badge";
import { formatDateField } from "../../lib/format-date";
import { ScheduledAt } from "../scheduled-at";
import { latestMemoryDate } from "../../lib/agent-overview";
import { runRest } from "../../lib/addresses";
import { linkedSpacePath } from "../../lib/across-spaces";
import { agentConfigurationHref } from "../../lib/settings-section-href";
import { searchOf } from "../../lib/url-search";
import { OperationalStat } from "../operational-stat";
import { DetailSectionCard } from "../detail-section-card";
import { RoleLimitNotice } from "../role-limit-notice";
import { SkeletonBadge, SkeletonLine } from "../skeleton-line";
import { AvailabilityCard, AvailabilityCardSkeleton } from "../package-detail/availability-card";

/** What the sheet asks of the role: the catalogue's floor. */
const SHEET_READ = ["spaces:read"];

/**
 * The Definition card's way to the sheet: « Voir le package » in its header for a reader the sheet
 * opens for, else, once that is known, what the role refuses where the link would be. The card and
 * its skeleton draw both from here.
 */
function useDefinitionSheetLink(packageId: string | undefined) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens, settled } = useSheetOpens();
  const open = !!packageId && opens(packageId);
  return {
    headerAction:
      open && packageId
        ? { label: t("detail.overview.viewPackage"), to: sheet(packageId) }
        : undefined,
    refusal: settled && !open && (
      <div className="border-t p-4">
        <RoleLimitNotice
          refusal={{ refusal: "agents:detail.roleLimit.section", needs: SHEET_READ }}
        />
      </div>
    ),
  };
}

/** A figure read from a query: a placeholder while it loads, « unknown » when the read failed. */
function QueryValue({
  loading,
  error,
  skeleton = "w-10",
  children,
}: {
  loading: boolean;
  error: boolean;
  skeleton?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  // In the value's own line box (`OperationalStat`'s `dd`), so the figure lands in place.
  if (loading) return <SkeletonLine className={skeleton} />;
  return error ? t("detail.overview.unknown") : children;
}

export function AgentOverviewTab({
  packageId,
  detail,
}: {
  packageId: string;
  detail: AgentDetail;
}) {
  return (
    <div className="flex flex-col gap-8">
      <AgentDefinitionCard packageId={packageId} detail={detail} />
      <OperationalSummary packageId={packageId} detail={detail} />
    </div>
  );
}

/**
 * What the agent is, read-only: its description and what it uses. It is edited on its sheet, which
 * the card's header opens (spec §6.1: one place to edit a fact).
 */
function AgentDefinitionCard({ packageId, detail }: { packageId: string; detail: AgentDetail }) {
  const { t } = useTranslation(["agents", "common"]);
  const packagePath = usePackagePagePath();
  const sheetLink = useDefinitionSheetLink(packageId);
  const skills = detail.dependencies.skills ?? [];
  const integrations = detail.dependencies.integrations;
  const uses = (
    label: string,
    items: readonly { id: string; name?: string }[],
    type: "skill" | "integration",
  ) => (
    <OperationalStat
      size="sm"
      label={label}
      value={
        items.length === 0 ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <span className="flex flex-wrap gap-x-3 gap-y-1">
            {items.map((item) => {
              // A skill has no Studio page: its sheet, named only to a reader it opens for.
              const to = packagePath(type, item.id);
              return to ? (
                <Link key={item.id} to={to} className="text-primary hover:underline">
                  {item.name || item.id}
                </Link>
              ) : (
                <span key={item.id}>{item.name || item.id}</span>
              );
            })}
          </span>
        )
      }
    />
  );
  return (
    <DetailSectionCard
      title={t("detail.overview.definition")}
      icon={FileText}
      bodyClassName="p-0"
      headerAction={sheetLink.headerAction}
    >
      <dl className="divide-y">
        <OperationalStat
          size="sm"
          label={t("detail.overview.description")}
          value={
            detail.description || (
              <span className="text-muted-foreground">{t("detail.overview.noDescription")}</span>
            )
          }
        />
        {uses(t("common:nav.skills"), skills, "skill")}
        {uses(t("common:nav.integrations"), integrations, "integration")}
      </dl>
      {/* Where the sheet's link would be: what the role refuses, as the Studio page said it. */}
      {sheetLink.refusal}
    </DetailSectionCard>
  );
}

/** The live counters, read only where they are shown. */
function OperationalSummary({ packageId, detail }: { packageId: string; detail: AgentDetail }) {
  const { t } = useTranslation("agents");
  const location = useLocation();
  // The detail counts the space it was read in. In « Tous les espaces » the figures follow the
  // tabs instead: the agent's runs, schedules and memory in every space the reader reaches.
  const spanning = useSpansSpaces();
  const studio = useStudioPath();
  const latest = useAgentLatestRunAcross(packageId, { enabled: spanning });
  const active = useAgentRunsInFlightAcross(packageId, { enabled: spanning });
  const latestRun = latest.data?.data[0];
  const lastRun = spanning
    ? latestRun && {
        id: latestRun.id,
        status: latestRun.status,
        started_at: latestRun.started_at,
        spaceId: latestRun.spaceId,
      }
    : detail.last_run && { ...detail.last_run, spaceId: undefined };
  const runningRuns = spanning ? active.total : detail.running_runs;
  const {
    data: schedules,
    isLoading: schedulesLoading,
    isError: schedulesError,
    isSuccess: schedulesSuccess,
  } = useSchedules(packageId, { spanning });
  const {
    data: memories,
    isLoading: memoriesLoading,
    isError: memoriesError,
  } = useAgentMemories(packageId, { spanning });
  const {
    data: pinned,
    isLoading: pinnedLoading,
    isError: pinnedError,
  } = useAgentPinned(packageId, { spanning });
  const nextSchedule = schedules
    ?.filter((schedule) => schedule.enabled && schedule.next_run_at)
    .reduce<(typeof schedules)[number] | undefined>(
      (soonest, schedule) =>
        !soonest || schedule.next_run_at! < soonest.next_run_at! ? schedule : soonest,
      undefined,
    );
  const activeScheduleCount = schedules?.filter((schedule) => schedule.enabled).length;
  const latestMemory = pinned && memories ? latestMemoryDate(pinned, memories) : undefined;

  const destination = (hash: string, key?: string, value?: string) => {
    const search = new URLSearchParams(location.search);
    if (hash === "#runs") search.delete("agentRunStatus");
    if (hash === "#memory") search.delete("agentMemory");
    if (key && value) search.set(key, value);
    return { pathname: location.pathname, search: searchOf(search), hash };
  };
  const memoryTo =
    (pinned?.length ?? 0) + (memories?.length ?? 0) > 0 ? destination("#memory") : undefined;

  return (
    <div className="flex flex-col gap-8" data-agent-operational-overview>
      {/* The working space's: « Tous les espaces » has none to say. */}
      {!spanning && detail.availability && (
        <AvailabilityCard type="agent" packageId={packageId} availability={detail.availability} />
      )}
      <div className="grid gap-6 xl:grid-cols-3">
        <DetailSectionCard title={t("detail.overview.runs")} icon={PlayCircle} bodyClassName="p-0">
          {/* A container for the compact status below: it follows the card's width. */}
          <dl className="@container grid h-full divide-y">
            <OperationalStat
              size="sm"
              label={
                <span className="flex flex-wrap items-center gap-2">
                  {t("detail.overview.lastRun")}
                  {lastRun && <RunStatusBadge status={lastRun.status} compact />}
                </span>
              }
              value={
                <QueryValue
                  loading={spanning && latest.isLoading}
                  error={spanning && latest.isError}
                  skeleton="w-32"
                >
                  {lastRun?.started_at ? (
                    formatDateField(lastRun.started_at, "datetime")
                  ) : lastRun ? (
                    // A run not started yet: its badge says so.
                    "—"
                  ) : (
                    <span className="text-muted-foreground">{t("detail.overview.noRuns")}</span>
                  )}
                </QueryValue>
              }
              target={
                lastRun
                  ? {
                      to: linkedSpacePath(studio(runRest(packageId, lastRun.id)), lastRun.spaceId),
                    }
                  : undefined
              }
            />
            <OperationalStat
              size="sm"
              label={t("schedule.paramNextRun")}
              value={
                schedulesLoading ? (
                  <SkeletonLine className="w-32" />
                ) : nextSchedule?.next_run_at ? (
                  <ScheduledAt at={nextSchedule.next_run_at} timeZone={nextSchedule.timezone} />
                ) : (
                  <span className="text-muted-foreground">
                    {t(schedulesError ? "detail.overview.unknown" : "detail.overview.noSchedule")}
                  </span>
                )
              }
              target={
                nextSchedule?.next_run_at
                  ? { to: agentConfigurationHref(location.pathname, "schedules") }
                  : undefined
              }
            />
          </dl>
        </DetailSectionCard>

        <DetailSectionCard
          title={t("detail.overview.activity")}
          icon={ChartNoAxesCombined}
          bodyClassName="p-0"
        >
          <dl className="grid h-full grid-cols-2 divide-x xl:grid-cols-1 xl:divide-x-0 xl:divide-y">
            <OperationalStat
              label={t("detail.overview.runningRuns")}
              value={
                <QueryValue
                  loading={spanning && active.isLoading}
                  error={spanning && active.isError}
                >
                  {String(runningRuns ?? 0)}
                </QueryValue>
              }
              target={
                (runningRuns ?? 0) > 0
                  ? { to: destination("#runs", "agentRunStatus", "running") }
                  : undefined
              }
            />
            <OperationalStat
              label={t("detail.overview.activeSchedules")}
              value={
                <QueryValue loading={schedulesLoading} error={schedulesError || !schedulesSuccess}>
                  {String(activeScheduleCount)}
                </QueryValue>
              }
              target={
                activeScheduleCount && activeScheduleCount > 0
                  ? { to: agentConfigurationHref(location.pathname, "schedules") }
                  : undefined
              }
            />
          </dl>
        </DetailSectionCard>

        <DetailSectionCard
          title={t("detail.overview.memoryActivity")}
          icon={Database}
          bodyClassName="p-0"
          headerAction={
            memoryTo ? { label: t("detail.overview.openMemory"), to: memoryTo } : undefined
          }
        >
          <dl className="grid h-full grid-cols-1 divide-y sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:grid-cols-1 lg:divide-x-0 lg:divide-y">
            <OperationalStat
              label={t("detail.overview.pinnedItems")}
              value={
                <QueryValue loading={pinnedLoading} error={pinnedError}>
                  {String(pinned?.length ?? 0)}
                </QueryValue>
              }
              target={
                pinned && pinned.length > 0
                  ? { to: destination("#memory", "agentMemory", "pinned") }
                  : undefined
              }
            />
            <OperationalStat
              label={t("detail.overview.archivedItems")}
              value={
                <QueryValue loading={memoriesLoading} error={memoriesError}>
                  {String(memories?.length ?? 0)}
                </QueryValue>
              }
              target={
                memories && memories.length > 0
                  ? { to: destination("#memory", "agentMemory", "archive") }
                  : undefined
              }
            />
            <OperationalStat
              label={t("detail.overview.lastUpdated")}
              value={
                <QueryValue
                  loading={pinnedLoading || memoriesLoading}
                  error={pinnedError || memoriesError}
                  skeleton="w-32"
                >
                  {latestMemory ? formatDateField(latestMemory, "datetime") : "—"}
                </QueryValue>
              }
            />
          </dl>
        </DetailSectionCard>
      </div>
    </div>
  );
}

/** An `OperationalStat` value on its way: a bar in the value's own line box. */
function StatValueSkeleton({ size = "md" }: { size?: "md" | "sm" }) {
  return <SkeletonLine className={size === "md" ? "w-10" : "w-32"} />;
}

/**
 * The overview panel while the agent loads (`PackageDetailSkeleton`): the three summary cards
 * drawn by the very components the loaded panel uses, labels included — only the values wait.
 */
export function AgentOverviewSkeleton() {
  const { t } = useTranslation(["agents", "common"]);
  const spanning = useSpansSpaces();
  // The page's own verdict before the detail gives the placements it is judged among: without
  // `agents:read` the Aperçu is the role's notice, not the definition.
  const fullRead = useSpacesFor({ permission: "agents:read" }).offered;
  // The sheet's link or the role's refusal, as the loaded card draws them: the library tells.
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const sheetLink = useDefinitionSheetLink(scope && name ? `${scope}/${name}` : undefined);
  if (!fullRead) return <Skeleton className="h-[3.25rem] w-full rounded-lg" />;
  return (
    <div className="flex flex-col gap-8">
      <DetailSectionCard
        title={t("detail.overview.definition")}
        icon={FileText}
        bodyClassName="p-0"
        headerAction={sheetLink.headerAction}
      >
        <dl className="divide-y">
          <OperationalStat
            size="sm"
            label={t("detail.overview.description")}
            value={<StatValueSkeleton size="sm" />}
          />
          <OperationalStat
            size="sm"
            label={t("common:nav.skills")}
            value={<StatValueSkeleton size="sm" />}
          />
          <OperationalStat
            size="sm"
            label={t("common:nav.integrations")}
            value={<StatValueSkeleton size="sm" />}
          />
        </dl>
        {sheetLink.refusal}
      </DetailSectionCard>
      <div className="flex flex-col gap-8">
        {/* Drawn out of « Tous les espaces », where the card exists. */}
        {!spanning && <AvailabilityCardSkeleton />}
        <div className="grid gap-6 xl:grid-cols-3">
          <DetailSectionCard
            title={t("detail.overview.runs")}
            icon={PlayCircle}
            bodyClassName="p-0"
          >
            <dl className="grid h-full divide-y">
              <OperationalStat
                size="sm"
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    {t("detail.overview.lastRun")}
                    <SkeletonBadge className="w-16 gap-1" />
                  </span>
                }
                value={<StatValueSkeleton size="sm" />}
              />
              <OperationalStat
                size="sm"
                label={t("schedule.paramNextRun")}
                value={<StatValueSkeleton size="sm" />}
              />
            </dl>
          </DetailSectionCard>
          <DetailSectionCard
            title={t("detail.overview.activity")}
            icon={ChartNoAxesCombined}
            bodyClassName="p-0"
          >
            <dl className="grid h-full grid-cols-2 divide-x xl:grid-cols-1 xl:divide-x-0 xl:divide-y">
              <OperationalStat
                label={t("detail.overview.runningRuns")}
                value={<StatValueSkeleton />}
              />
              <OperationalStat
                label={t("detail.overview.activeSchedules")}
                value={<StatValueSkeleton />}
              />
            </dl>
          </DetailSectionCard>
          <DetailSectionCard
            title={t("detail.overview.memoryActivity")}
            icon={Database}
            bodyClassName="p-0"
          >
            <dl className="grid h-full grid-cols-1 divide-y sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:grid-cols-1 lg:divide-x-0 lg:divide-y">
              <OperationalStat
                label={t("detail.overview.pinnedItems")}
                value={<StatValueSkeleton />}
              />
              <OperationalStat
                label={t("detail.overview.archivedItems")}
                value={<StatValueSkeleton />}
              />
              <OperationalStat
                label={t("detail.overview.lastUpdated")}
                value={<StatValueSkeleton size="sm" />}
              />
            </dl>
          </DetailSectionCard>
        </div>
      </div>
    </div>
  );
}
