// SPDX-License-Identifier: Apache-2.0

import { Alert } from "@appstrate/ui/components/alert";
import { useState, useEffect } from "react";
import { useParams, useNavigate, Link } from "react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { usePermissions } from "../hooks/use-permissions";
import { useCanReach } from "../hooks/use-can-reach";
import { useStudioPath } from "../hooks/use-scope";
import { scheduleRest, packageRest } from "../lib/addresses";
import { ConfirmModal } from "../components/confirm-modal";
import { Button } from "@appstrate/ui/components/button";
import { AlertDescription } from "@appstrate/ui/components/alert";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { DetailSectionCard } from "../components/detail-section-card";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { RoleLimitNotice } from "../components/role-limit-notice";
import { PageActionsMenu } from "../components/page-actions-menu";
import { DetailBar } from "../components/detail-bar";
import { BAR_TILE_CLASS } from "../lib/detail-bar";
import { DisabledReasonTooltip } from "../components/disabled-reason-tooltip";
import { EmptyState } from "../components/page-states";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { ScheduleDetailSkeleton, SettingsSkeleton } from "../components/loading-skeletons";
import { ActorLabel } from "../components/actor-label";
import { Badge } from "@appstrate/ui/components/badge";
import { ParameterFacts, ToldFacts } from "../components/run-detail/run-input-facts";
import { ScopedRunList } from "../components/scoped-run-list";
import { NextRunPreview } from "../components/next-run-preview";
import { useFirstRunsPage } from "../hooks/use-paginated-runs";
import { ScheduleStatusBadge } from "../components/schedule-status-badge";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { useScheduleById, useDeleteSchedule } from "../hooks/use-schedules";
import { useCanWriteSchedule } from "../hooks/use-can-write-schedule";
import { isQueryInFlight } from "../lib/query-state";
import { canReadRuns, RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { ScheduleActionsMenu, ScheduleSettings } from "../components/schedule-settings";
import {
  scheduleNextRunAt,
  scheduleSettingsHref,
  type ScheduleSettingsSection,
} from "../lib/schedule-options";
import { formatDateField } from "../lib/format-date";
import { ScheduledAt } from "../components/scheduled-at";
import { parseCron } from "../lib/cron-frequency";
import { describeFrequency } from "../lib/frequency-summary";
import {
  Pause,
  Clock,
  CalendarClock,
  FileInput,
  CirclePlay,
  LayoutGrid,
  Play,
  Settings2,
} from "lucide-react";

type ScheduleTab = "overview" | "runs" | "settings";
const SCHEDULE_TABS: readonly ScheduleTab[] = ["overview", "runs", "settings"];

/** The schedule's runs, settings and actions are read in its own space (`ResourceReadSpace`). */
export function ScheduleDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  return (
    <ResourceReadSpace key={id} kind="schedule" id={id} pending={<ScheduleDetailSkeleton />}>
      <ScheduleDetailBody />
    </ResourceReadSpace>
  );
}

function ScheduleDetailBody() {
  const { t } = useTranslation(["agents", "common"]);
  const { can } = usePermissions();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const studio = useStudioPath();

  const scheduleQuery = useScheduleById(id);
  const { data: schedule, error } = scheduleQuery;
  const deleteSchedule = useDeleteSchedule();
  const mayWrite = useCanWriteSchedule(schedule);

  // A schedule's runs are runs: `schedules:read` alone does not list them.
  // The tab stays for every role; without the permission its content says so.
  const readsRuns = canReadRuns(can);
  const [activeTab, setActiveTab] = useTabWithHash(SCHEDULE_TABS, "overview");
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (isQueryInFlight(scheduleQuery)) return <ScheduleDetailSkeleton />;
  if (error || !schedule) return <UnreadableDetail kind="schedule" id={id ?? ""} error={error} />;
  const tabs: DetailTab<ScheduleTab>[] = [
    { value: "overview", label: t("detail.overview.summary"), icon: LayoutGrid },
    { value: "runs", label: t("common:nav.runs"), icon: Play },
    { value: "settings", label: t("common:nav.settings"), icon: Settings2 },
  ];
  const disabledReason = schedule.disabled_reason
    ? t(`schedule.disabledReason.${schedule.disabled_reason}`)
    : null;

  return (
    <div>
      <DetailTabs value={activeTab} onChange={setActiveTab}>
        <DetailBar
          title={schedule.name || t("schedule.unnamed")}
          icon={
            <span className={BAR_TILE_CLASS}>
              <CalendarClock aria-hidden />
            </span>
          }
          badge={<ScheduleStatusBadge schedule={schedule} />}
          trail={[{ label: t("common:nav.schedules"), href: studio("schedules") }]}
          tabs={tabs}
          actions={
            <>
              {/* A schedule running as ANOTHER member is an org owner/admin
                  act: the page deed stays where it always is, disabled,
                  and says why. */}
              {can("schedules:write") && !mayWrite && (
                <DisabledReasonTooltip reason={t("schedule.memberGoverned")}>
                  <PageActionsMenu disabled />
                </DisabledReasonTooltip>
              )}
              {mayWrite && (
                <ScheduleActionsMenu
                  schedule={schedule}
                  onDelete={() => setConfirmOpen(true)}
                  deletePending={deleteSchedule.isPending}
                />
              )}
            </>
          }
        />
        {/* Disabled by the platform, not by a person: say why in the band
            between the header and the tabs, where the agent page says what
            blocks it. A lost connection is repaired in the form's connection
            choice, so the alert opens it. */}
        {disabledReason && (
          <Alert
            variant="warning"
            icon={Pause}
            className="mb-4"
            action={
              mayWrite &&
              schedule.disabled_reason?.startsWith("connection_") && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    navigate(scheduleSettingsHref(studio(scheduleRest(schedule.id)), "connections"))
                  }
                >
                  {t("schedule.chooseConnections")}
                </Button>
              )
            }
          >
            <AlertDescription>{disabledReason}</AlertDescription>
          </Alert>
        )}
        <DetailTabPanel value="runs">
          {readsRuns ? (
            <ScheduleHistory schedule={schedule} />
          ) : (
            <RoleLimitNotice
              refusal={{ refusal: "agents:schedule.roleLimit.runs", needs: RUNS_READ_PERMISSIONS }}
            />
          )}
        </DetailTabPanel>

        <DetailTabPanel value="overview">
          <ScheduleParams schedule={schedule} />
        </DetailTabPanel>

        <DetailTabPanel value="settings" framed>
          {/* The settings seed their fields once: never from a list row that may be stale. */}
          {scheduleQuery.isPlaceholderData ? (
            <div className="p-6">
              <SettingsSkeleton />
            </div>
          ) : (
            <ScheduleSettings schedule={schedule} />
          )}
        </DetailTabPanel>
      </DetailTabs>

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t("schedule.deleteTitle")}
        confirmLabel={t("common:btn.delete")}
        description={t("schedule.deleteConfirm")}
        isPending={deleteSchedule.isPending}
        onConfirm={() => {
          deleteSchedule.mutate(
            { id: schedule.id, spaceId: schedule.spaceId },
            {
              onSuccess: () => {
                setConfirmOpen(false);
                toast.success(t("schedule.deleted"));
                navigate(studio("schedules"));
              },
            },
          );
        }}
      />
    </div>
  );
}

// ─── Params Tab ──────────────────────────────────────────

function ScheduleParams({
  schedule,
}: {
  schedule: NonNullable<ReturnType<typeof useScheduleById>["data"]>;
}) {
  const { t } = useTranslation(["agents"]);
  const canReach = useCanReach();
  const studio = useStudioPath();
  const agentPath = studio(packageRest("agent", schedule.packageId));
  const nextRunAt = scheduleNextRunAt(schedule);
  const agentDisplayName = schedule.agent_name;
  const { message } = schedule;
  const parameters = Object.entries(schedule.input ?? {});
  const navigate = useNavigate();
  const open = (section: ScheduleSettingsSection) => ({
    label: t("schedule.settings.open"),
    onClick: () => navigate(scheduleSettingsHref(studio(scheduleRest(schedule.id)), section)),
  });

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <DetailSectionCard
        title={t("run.infoExecution")}
        icon={CirclePlay}
        headerAction={open("execution")}
      >
        <FactGrid columns={2}>
          <Fact label={t("schedule.agent")}>
            {canReach(agentPath) ? (
              <Link className="text-primary hover:underline" to={agentPath}>
                {agentDisplayName}
              </Link>
            ) : (
              agentDisplayName
            )}
          </Fact>
          <Fact label={t("schedule.paramActor")}>
            {schedule.actor_name ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <ActorLabel
                  actor_type={schedule.actor_type}
                  actor_name={schedule.actor_name}
                  iconSize="size-3.5"
                />
                {schedule.actor_type && (
                  <Badge variant="outline" className="px-1 py-0 text-[10px]">
                    {t(
                      schedule.actor_type === "end_user"
                        ? "actorSelect.badgeEndUser"
                        : "actorSelect.badgeMember",
                    )}
                  </Badge>
                )}
              </span>
            ) : (
              "–"
            )}
          </Fact>
          <Fact label={t("run.infoVersion")}>
            {schedule.version_override || t("schedule.inheritedVersion")}
          </Fact>
        </FactGrid>
      </DetailSectionCard>
      <DetailSectionCard
        title={t("schedule.settings.recurrence")}
        icon={CalendarClock}
        headerAction={open("recurrence")}
      >
        <FactGrid>
          <Fact label={t("schedule.settings.recurrence")}>
            {describeFrequency(parseCron(schedule.cron_expression)) ?? schedule.cron_expression}
          </Fact>
          <Fact label={t("schedule.timezone")}>{schedule.timezone}</Fact>
          <Fact label={t("schedule.paramNextRun")}>
            {nextRunAt ? (
              <ScheduledAt at={nextRunAt} timeZone={schedule.timezone} />
            ) : (
              t("schedule.noNextRun")
            )}
          </Fact>
          <Fact label={t("schedule.paramLastRun")}>
            {schedule.last_run_at
              ? formatDateField(schedule.last_run_at, "datetime", schedule.timezone)
              : t("schedule.notRunYet")}
          </Fact>
        </FactGrid>
      </DetailSectionCard>
      <DetailSectionCard
        title={t("detail.configuration.inputsShort")}
        icon={FileInput}
        headerAction={open("inputs")}
        className="lg:col-span-2"
      >
        <p className="text-muted-foreground mb-4 text-sm">{t("schedule.inputHint")}</p>
        {message || parameters.length > 0 ? (
          <FactGrid columns={1}>
            <ToldFacts
              message={message}
              parameters={parameters.length > 0 && <ParameterFacts entries={parameters} />}
            />
          </FactGrid>
        ) : (
          <p className="text-muted-foreground text-sm">{t("schedule.noInput")}</p>
        )}
      </DetailSectionCard>
    </div>
  );
}

// ─── History Tab ─────────────────────────────────────────

function ScheduleHistory({
  schedule,
}: {
  schedule: NonNullable<ReturnType<typeof useScheduleById>["data"]>;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const agentName = schedule.agent_name;

  const isActive = schedule.enabled;

  // The same query ScopedRunList makes (default page size), so React Query
  // serves both from one fetch.
  // We only need the first run for the "next run" preview row.
  const runsQuery = useFirstRunsPage({ scheduleId: schedule.id });
  const { data } = runsQuery;
  const firstExec = data?.data?.[0];

  // Show the fake "next run" row only if the last run started > 30s ago.
  const lastStartedAt = firstExec?.started_at;
  const [showNext, setShowNext] = useState(true);

  /* oxlint-disable react/set-state-in-effect -- syncing with wall clock timer */
  useEffect(() => {
    if (!lastStartedAt) {
      setShowNext(true);
      return;
    }
    const elapsed = Date.now() - new Date(lastStartedAt).getTime();
    if (elapsed > 30_000) {
      setShowNext(true);
      return;
    }
    setShowNext(false);
    const timer = setTimeout(() => setShowNext(true), 30_000 - elapsed);
    return () => clearTimeout(timer);
  }, [lastStartedAt]);
  /* oxlint-enable react/set-state-in-effect */

  const nextRunAt = scheduleNextRunAt(schedule);
  const previewRow =
    isActive && showNext && nextRunAt ? (
      <NextRunPreview
        // The last run's + 1: unknown while the runs load.
        runNumber={isQueryInFlight(runsQuery) ? null : (firstExec?.runNumber ?? 0) + 1}
        agentName={agentName}
        schedule_name={schedule.name || t("schedule.unnamed")}
        next_run_at={nextRunAt}
        timezone={schedule.timezone}
      />
    ) : null;

  return (
    <ScopedRunList
      scope={{ scheduleId: schedule.id }}
      banner={previewRow}
      emptyState={
        <div className="p-6">
          <EmptyState message={t("schedule.noRuns")} icon={Clock} compact />
        </div>
      }
    />
  );
}
