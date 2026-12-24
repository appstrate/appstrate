// SPDX-License-Identifier: Apache-2.0

import { Card } from "@appstrate/ui/components/card";
import { usePermissions } from "../hooks/use-permissions";
import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Trans, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  ACTIVE_RUN_STATUSES,
  type AgentListItem,
  type EnrichedRun,
  type EnrichedSchedule,
} from "@appstrate/shared-types";
import { ArrowRight, Bot, MessageSquareText, Copy, LayoutDashboard, Sparkles } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { PackageIcon } from "../components/package-icon";
import { EmptyState } from "../components/page-states";
import { ChoiceCard } from "../components/choice-card";
import { Modal } from "../components/modal";
import { PageHeader } from "../components/page-header";
import { PageActionsMenu } from "../components/page-actions-menu";
import { ScheduleStateBadges } from "../components/schedule-status-badge";
import { PackageCard } from "../components/package-card";
import { CardList } from "../components/card-list";
import { RowSpaceName, RunRow } from "../components/run-row";
import { formatPercent } from "../lib/format-number";
import { scheduleLabel, scheduleNextRunAt } from "../lib/schedule-options";
import { agentCardItem } from "../lib/package-card-item";
import { spacesWhere } from "../lib/space-lists";
import { withAllSpaces } from "../lib/space-filter";
import { useSpaceLink } from "../hooks/use-current-space";
import { useChatCan } from "../modules/chat/use-chat-runtime";
import { useCanReach } from "../hooks/use-can-reach";
import { useSpaces } from "../hooks/use-spaces";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { chatHandoffState } from "../lib/creation-handoff";
import { ScheduledAt } from "../components/scheduled-at";
import { dashboardSections } from "../lib/dashboard-sections";
import { scheduleRest } from "../lib/addresses";
import { toast } from "sonner";
import { SkeletonLine } from "../components/skeleton-line";
import { useStudioPath, useChatPath } from "../hooks/use-scope";

const CODING_AGENT_SETUP_URL = "https://raw.githubusercontent.com/appstrate/skills/main/README.md";

const CODING_AGENT_SETUP_PROMPT = `Fetch and follow the Appstrate coding-agent setup instructions from ${CODING_AGENT_SETUP_URL}. Install the relevant Appstrate skills, then ask me what I want to create, run, or monitor in this workspace.`;

export interface DashboardData {
  firstName: string;
  /** « Tous les espaces »: the rows are every space's, each naming its space. */
  spanning: boolean;
  agents: AgentListItem[];
  /** The latest lines, a conversation held with runs being one. */
  runs: EnrichedRun[];
  /**
   * What the cards count: how many runs there are, and the latest ones, every message included.
   * Like `runningTotal`, `undefined` while it loads, `null` when it could not be read.
   */
  figures: { total: number; data: Pick<EnrichedRun, "status">[] } | null | undefined;
  runningTotal: number | null | undefined;
  /** Every schedule: the active ones are counted, the soonest listed. */
  schedules: EnrichedSchedule[];
  agentName: (run: EnrichedRun) => string;
}

function SectionHeading({
  title,
  href,
  action,
  spanning,
}: {
  title: string;
  href: string;
  action: string;
  spanning: boolean;
}) {
  return (
    <div className="mb-3 flex items-center justify-between gap-4">
      <h2 className="text-base font-semibold tracking-tight">{title}</h2>
      <Link
        to={withAllSpaces(href, spanning)}
        className="text-muted-foreground hover:text-primary inline-flex items-center gap-1 text-xs font-medium transition-colors"
      >
        {action}
        <ArrowRight className="size-3.5" />
      </Link>
    </div>
  );
}

/**
 * The greeting: drawn at once, its running count a placeholder until the runs answer. The
 * assistant names no space: its chat door opens as it is (in « Tous les espaces » a conversation
 * acting across spaces), offered where some space opens the chat.
 */
export function DashboardHeader({
  firstName,
  runningCount,
}: {
  firstName: string;
  runningCount?: number | null;
}) {
  const { t, i18n } = useTranslation("agents");
  const canReach = useCanReach();
  const chat = useChatPath();
  const chatReachable = canReach(chat());
  // The chat acts across the caller's spaces: writing is judged over them, as the product tabs do.
  const canChat = useChatCan()("chat:write");
  const { copy } = useCopyToClipboard();
  const navigate = useNavigate();
  const [assistOpen, setAssistOpen] = useState(false);
  const date = new Intl.DateTimeFormat(i18n.language, {
    weekday: "long",
    day: "numeric",
    month: "long",
    // oxlint-disable-next-line react/purity -- a render past midnight must show the new day
  }).format(new Date());

  const openChat = () => {
    setAssistOpen(false);
    navigate(chat(), { state: chatHandoffState({ draft: t("dashboard.askAi.draft") }) });
  };

  const copyCodingAgentSetup = async () => {
    if (await copy(CODING_AGENT_SETUP_PROMPT))
      toast.success(t("dashboard.askAi.codingAgentCopied"));
  };

  return (
    <>
      <PageHeader
        title={
          firstName
            ? t("dashboard.greeting", { name: firstName })
            : t("dashboard.greetingAnonymous")
        }
        variant="collection"
        breadcrumbs={[{ label: t("common:nav.dashboard") }]}
        description={
          runningCount === undefined ? (
            <SkeletonLine className="w-56 text-sm" />
          ) : (
            <span className="block first-letter:uppercase">
              {runningCount === null
                ? date
                : t("dashboard.subtitle", { date, count: runningCount })}
            </span>
          )
        }
        actions={
          <PageActionsMenu
            primary={{
              id: "ask-ai",
              label: t("dashboard.askAi.title"),
              icon: Sparkles,
              onSelect: () => setAssistOpen(true),
            }}
          />
        }
      />

      {assistOpen && (
        <Modal
          onClose={() => setAssistOpen(false)}
          title={t("dashboard.askAi.title")}
          className="sm:max-w-xl"
        >
          <p className="text-muted-foreground text-sm">{t("dashboard.askAi.description")}</p>
          <div className="flex flex-col gap-2">
            {/* Offered where the scope's chat opens (the module loaded AND the caller's grants) and the caller may write in it. */}
            {chatReachable && canChat && (
              <ChoiceCard
                icon={MessageSquareText}
                title={t("dashboard.askAi.chat")}
                description={t("dashboard.askAi.chatDescription")}
                onClick={openChat}
              />
            )}
            <ChoiceCard
              icon={Bot}
              title={t("dashboard.askAi.codingAgent")}
              adornment={<Copy className="size-3.5" />}
              description={t("dashboard.askAi.codingAgentDescription")}
              onClick={() => void copyCodingAgentSetup()}
            />
          </div>
        </Modal>
      )}
    </>
  );
}

function MetricCard({
  label,
  value,
  detail,
  className,
}: {
  label: string;
  /** Absent while the read behind it loads, as `detail`. */
  value?: string | number;
  detail?: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("flex min-h-32 flex-col justify-between p-4", className)}>
      <span className="text-muted-foreground text-xs font-medium">{label}</span>
      <div>
        <p className="text-3xl font-semibold tabular-nums">
          {value ?? <SkeletonLine className="w-12" />}
        </p>
        <p className="text-muted-foreground mt-1 text-xs">
          {detail ?? <SkeletonLine className="w-32" />}
        </p>
      </div>
    </Card>
  );
}

function RecentAgents({ agents, spanning }: { agents: AgentListItem[]; spanning: boolean }) {
  const { t } = useTranslation("common");
  return (
    <div
      className="no-scrollbar scroll-fade-x scroll-buttons-x flex gap-3 overflow-x-auto pb-1"
      data-scroll-prev={t("pagination.previous")}
      data-scroll-next={t("pagination.next")}
    >
      {agents.map((agent) => {
        const item = agentCardItem(agent);
        return (
          // Spanning, a card names its spaces; its run acts in one of them, asked where several do.
          <div key={item.id} className="w-[19rem] shrink-0">
            <PackageCard {...item} showSpace={spanning} headingLevel={3} />
          </div>
        );
      })}
    </div>
  );
}

function RecentRuns({
  runs,
  agentName,
  agentById,
  spanning,
}: {
  runs: EnrichedRun[];
  agentName: (run: EnrichedRun) => string;
  agentById: Map<string, AgentListItem>;
  /** « Tous les espaces »: each row names its space. */
  spanning: boolean;
}) {
  return (
    <CardList>
      {runs.slice(0, 7).map((run) => (
        <RunRow
          key={run.id}
          run={run}
          agentName={agentName(run)}
          agent={run.packageId ? agentById.get(run.packageId) : undefined}
          spanning={spanning}
        />
      ))}
    </CardList>
  );
}

function DashboardScheduleRow({
  schedule,
  agent,
  spanning,
}: {
  schedule: EnrichedSchedule;
  agent?: AgentListItem;
  spanning: boolean;
}) {
  const { t } = useTranslation("agents");
  const linkInSpace = useSpaceLink();
  const studio = useStudioPath();
  const nextRunAt = scheduleNextRunAt(schedule);
  return (
    <Link
      to={linkInSpace(studio(scheduleRest(schedule.id)), schedule.spaceId)}
      className="hover:bg-muted/50 flex min-h-[74px] items-center gap-3 px-4 py-3 transition-colors"
    >
      <PackageIcon
        type="agent"
        id={schedule.packageId}
        name={agent?.display_name}
        icon={agent?.icon}
        color={agent?.color}
        className="size-9 rounded-lg"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{scheduleLabel(schedule, t)}</p>
        <p className="text-muted-foreground mt-0.5 truncate text-xs">{schedule.agent_name}</p>
      </div>
      {spanning && <RowSpaceName spaceId={schedule.spaceId} />}
      <div className="shrink-0 text-right">
        <ScheduleStateBadges schedule={schedule} />
        <p className="text-muted-foreground mt-1 text-[11px] tabular-nums">
          {nextRunAt ? (
            <ScheduledAt at={nextRunAt} timeZone={schedule.timezone} variant="relative" />
          ) : (
            "—"
          )}
        </p>
      </div>
    </Link>
  );
}

function UpcomingSchedules({
  schedules,
  agentById,
  spanning,
}: {
  schedules: EnrichedSchedule[];
  agentById: Map<string, AgentListItem>;
  /** « Tous les espaces »: each row names its space. */
  spanning: boolean;
}) {
  return (
    <CardList>
      {schedules.map((schedule) => (
        <DashboardScheduleRow
          key={schedule.id}
          schedule={schedule}
          agent={agentById.get(schedule.packageId)}
          spanning={spanning}
        />
      ))}
    </CardList>
  );
}

function runFigures({ total, data }: NonNullable<DashboardData["figures"]>, t: TFunction) {
  const running = data.filter((run) => run.status === "running").length;
  const terminal = data.filter(
    (run) => !(ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status),
  );
  const successful = terminal.filter((run) => run.status === "success").length;
  return {
    runs: { value: total, detail: t("dashboard.metric.runsDetail", { count: running }) },
    success: {
      // No finished run has no rate: « 0 % » would read as every run failing.
      value: terminal.length ? formatPercent(successful / terminal.length) : "—",
      detail: t("dashboard.metric.successDetail", { successful, count: terminal.length }),
    },
  };
}

function dashboardMetrics(
  data: DashboardData,
  sections: ReturnType<typeof dashboardSections>,
  t: TFunction,
) {
  const figures = data.figures && runFigures(data.figures, t);
  const countsRuns = sections.recentRuns && figures !== null;
  const activeSchedules = data.schedules.filter((schedule) => schedule.enabled);
  // The five that fire soonest; an active schedule with no next run is counted, not listed.
  const upcomingSchedules = data.schedules
    .flatMap((schedule) => {
      const nextRunAt = scheduleNextRunAt(schedule);
      return nextRunAt ? [{ schedule, at: new Date(nextRunAt).getTime() }] : [];
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, 5)
    .map(({ schedule }) => schedule);

  return {
    upcomingSchedules,
    // A card whose read is closed to the caller, or failed, is dropped, not shown as 0.
    cards: [
      countsRuns && { label: t("common:nav.runs"), ...figures?.runs },
      sections.recentAgents && {
        label: t("dashboard.metric.agents"),
        value: data.agents.length,
        detail: t("dashboard.metric.agentsDetail", {
          count: data.agents.filter((agent) => agent.running_runs).length,
        }),
      },
      countsRuns && { label: t("dashboard.metric.success"), ...figures?.success },
      sections.schedules && {
        label: t("dashboard.metric.schedules"),
        value: activeSchedules.length,
        detail: upcomingSchedules[0]?.next_run_at ? (
          <Trans
            ns="agents"
            i18nKey="dashboard.metric.schedulesNext"
            components={{
              date: (
                <ScheduledAt
                  at={upcomingSchedules[0].next_run_at}
                  timeZone={upcomingSchedules[0].timezone}
                  variant="relative"
                />
              ),
            }}
          />
        ) : (
          t("dashboard.metric.schedulesNone")
        ),
      },
    ].filter((card) => card !== false),
  };
}

export function DashboardContent(data: DashboardData) {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const { can } = usePermissions();
  const { data: spaces } = useSpaces();
  // The dashboard is the fallback route and renders for ANY principal: each
  // section answers to the guard of the query that feeds it — in « Tous les
  // espaces », granted in some space (the org route lists those).
  const sections = dashboardSections(
    data.spanning ? (permission) => spacesWhere(spaces, (can) => can(permission)).length > 0 : can,
  );
  const metrics = dashboardMetrics(data, sections, t);
  const agentById = new Map(data.agents.map((agent) => [agent.id, agent]));
  // What is DRAWN, not merely readable: a readable section with nothing in it
  // is left out rather than drawn as an empty box.
  const shown = {
    recentAgents: sections.recentAgents && data.agents.length > 0,
    recentRuns: sections.recentRuns && data.runs.length > 0,
    schedules: sections.schedules && metrics.upcomingSchedules.length > 0,
  };

  if (!shown.recentAgents && !shown.recentRuns && !shown.schedules) {
    return (
      <div>
        <DashboardHeader firstName={data.firstName} runningCount={data.runningTotal} />
        <EmptyState
          message={t("dashboard.empty")}
          hint={t("dashboard.emptyHint")}
          icon={LayoutDashboard}
        />
      </div>
    );
  }

  return (
    <>
      <DashboardHeader firstName={data.firstName} runningCount={data.runningTotal} />
      <div className="flex flex-col gap-8">
        {metrics.cards.length > 0 && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {metrics.cards.map((metric) => (
              <MetricCard key={metric.label} {...metric} />
            ))}
          </div>
        )}

        {shown.recentAgents && (
          <section>
            <SectionHeading
              title={t("dashboard.recentAgents")}
              href={studio("agents")}
              action={t("dashboard.allAgents")}
              spanning={data.spanning}
            />
            <RecentAgents agents={data.agents} spanning={data.spanning} />
          </section>
        )}

        {/* The schedules column follows the same permission as its nav entry, so
          its link never 403s. When one column is absent the other takes the
          full width rather than leaving a hole. */}
        <div
          className={cn(
            "grid grid-cols-1 gap-6",
            shown.schedules &&
              shown.recentRuns &&
              "lg:grid-cols-[minmax(0,1.45fr)_minmax(20rem,0.8fr)]",
          )}
        >
          {shown.recentRuns && (
            <section className="min-w-0">
              <SectionHeading
                title={t("dashboard.recentRuns")}
                href={studio("runs")}
                action={t("dashboard.seeAll")}
                spanning={data.spanning}
              />
              <RecentRuns
                runs={data.runs}
                agentName={data.agentName}
                agentById={agentById}
                spanning={data.spanning}
              />
            </section>
          )}
          {shown.schedules && (
            <section className="min-w-0">
              <SectionHeading
                title={t("dashboard.upcomingSchedules")}
                href={studio("schedules")}
                action={t("common:nav.schedules")}
                spanning={data.spanning}
              />
              <UpcomingSchedules
                schedules={metrics.upcomingSchedules}
                agentById={agentById}
                spanning={data.spanning}
              />
            </section>
          )}
        </div>
      </div>
    </>
  );
}
