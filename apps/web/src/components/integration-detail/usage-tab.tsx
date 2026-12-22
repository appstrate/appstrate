// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's « Utilisation »: what its recorded calls add up to over a period, then the calls
 * themselves, in the space or, in « Tous les espaces », over every space where the reader
 * configures integrations.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useLocation, useNavigate } from "react-router";
import { ChartColumn } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";
import {
  useIntegrationUnusedAccess,
  useIntegrationUsage,
  type IntegrationUsage,
} from "../../hooks/use-integration-usage";
import { usePermissions } from "../../hooks/use-permissions";
import { useSpacesFor } from "../../hooks/use-space-action";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { formatDateField, formatDay } from "../../lib/format-date";
import { formatDuration } from "../../lib/format-duration";
import { failureRate, formatNumber, formatPercent } from "../../lib/format-number";
import {
  readerTimeZone,
  usageRange,
  USAGE_PERIOD_DAYS,
  USAGE_PERIODS,
  type UsagePeriod,
  type UsageRange,
} from "../../lib/usage-period";
import {
  changeUsageView,
  isNarrowed,
  readUsageView,
  usageHref,
  type UsageView,
} from "../../lib/usage-view";
import { DetailSectionCard } from "../detail-section-card";
import { CollectionTabs } from "../detail-tabs";
import { Waiting } from "../loading-skeletons";
import { OperationalStat } from "../operational-stat";
import { EmptyState, ErrorState } from "../page-states";
import { RoleLimitNotice } from "../role-limit-notice";
import { SkeletonLine } from "../skeleton-line";
import { SpaceTilesOf } from "../space-name";
import { CallJournal, CallJournalSkeleton } from "./call-journal";
import { DailyCallsChart, DailyCallsChartSkeleton } from "./daily-calls-chart";
import { UnusedAccessCard } from "./unused-access-card";
import { CallersCard, ToolsCard } from "./usage-tables";

const NEED = { permission: "integrations:configure" } as const;

export function IntegrationUsageTab({
  packageId,
  active,
  placedIn,
}: {
  packageId: string;
  /** On in the working space. */
  active: boolean;
  /** The spaces where it is placed, on or off, as far as the reader sees; `undefined` while they load. */
  placedIn: readonly string[] | undefined;
}) {
  const { ready } = usePermissions();
  const { spanning, offered, targets } = useSpacesFor(NEED, placedIn);
  // The figures count them all, the ones that no longer place the integration included.
  const { targets: counted } = useSpacesFor(NEED);
  if (!ready || (spanning && !placedIn))
    return (
      <Waiting>
        <IntegrationUsageSkeleton />
      </Waiting>
    );
  if (!offered)
    return (
      <RoleLimitNotice
        refusal={{ refusal: "agents:detail.roleLimit.section", needs: [NEED.permission] }}
      />
    );
  return (
    <UsagePanel
      packageId={packageId}
      spaces={counted}
      inactive={!spanning && !active}
      notCounted={
        spanning ? (placedIn ?? []).filter((id) => !counted.some((space) => space.id === id)) : []
      }
      readsAccess={targets.some(readsAgents)}
      countsAgents={counted.every(readsAgents)}
    />
  );
}

const readsAgents = (space: { permissions: readonly string[] }) =>
  space.permissions.includes("agents:read");

type CountedSpaces = ReturnType<typeof useSpacesFor>["targets"];

/** The view the address holds, and the address of any other. */
function useUsageView(spaces: CountedSpaces) {
  // One space alone is no filter.
  const offered = spaces.length > 1 ? spaces.map((space) => space.id) : [];
  const location = useLocation();
  const navigate = useNavigate();
  // Held while the tab is open: the bounds it gives are in the reads' keys.
  const [now] = useState(() => Date.now());
  const timeZone = readerTimeZone();
  const params = new URLSearchParams(location.search);
  const view = readUsageView(params, offered, now, timeZone);
  const hrefOf = (patch: Partial<UsageView>) =>
    usageHref(params, changeUsageView(view, patch, offered, now, timeZone));
  return {
    view,
    now,
    range: usageRange(view.period, now, timeZone),
    hrefOf,
    change: (patch: Partial<UsageView>) => void navigate(hrefOf(patch), { state: location.state }),
  };
}

function UsagePanel({
  packageId,
  spaces,
  inactive,
  notCounted,
  readsAccess,
  countsAgents,
}: {
  packageId: string;
  /** The spaces the figures count. */
  spaces: CountedSpaces;
  inactive: boolean;
  /** The spaces placing the integration that the figures leave out. */
  notCounted: readonly string[];
  /** The agents holding an access are agent content, asked where the reader reads some. */
  readsAccess: boolean;
  /** Where the reader reads the agents of some of the spaces only, their count is short. */
  countsAgents: boolean;
}) {
  const { t } = useTranslation("settings");
  const { view, now, range, hrefOf, change } = useUsageView(spaces);
  const usage = useIntegrationUsage(packageId, range);
  const access = useIntegrationUnusedAccess(packageId, readsAccess);
  const dates = {
    from: formatDay(range.start, "short", range.timeZone),
    to: formatDay(range.end, "short", range.timeZone),
  };
  const history = historyText(t, usage.data, view.period, range);
  const empty = (
    <EmptyState
      icon={ChartColumn}
      message={t("integration.usage.empty", dates)}
      hint={
        usage.data?.calls_recorded_since
          ? t("integration.usage.recordedSince", {
              date: formatDateField(usage.data.calls_recorded_since, "date"),
            })
          : t("integration.usage.emptyHint")
      }
    />
  );

  // A figure, a row or a day of the summary opens the calls: they are read from their top, clear of
  // the sticky header (the margin is more than its tallest, the page stops at its own top), and take
  // the focus the link followed lost by leaving the page.
  const top = useRef<HTMLDivElement>(null);
  const shown = useRef(view.view);
  useEffect(() => {
    if (view.view === shown.current) return;
    shown.current = view.view;
    if (view.view !== "calls") return;
    top.current?.scrollIntoView({ block: "nearest" });
    if (document.activeElement === document.body) top.current?.focus({ preventScroll: true });
  }, [view.view]);
  const views = [
    { value: "summary" as const, label: t("integration.usage.view.summary") },
    { value: "calls" as const, label: t("integration.usage.view.calls") },
  ];

  if (usage.data?.calls_recorded === false)
    return (
      <div className="bg-card rounded-lg border" data-testid="integration-usage">
        <EmptyState icon={ChartColumn} message={t("integration.usage.notRecorded")} />
      </div>
    );
  return (
    <div className="flex flex-col gap-6" data-testid="integration-usage">
      <div
        ref={top}
        role="group"
        aria-label={views.find(({ value }) => value === view.view)?.label}
        tabIndex={-1}
        className="focus-visible:outline-ring flex scroll-mt-80 flex-col gap-2 outline-offset-4"
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <CollectionTabs<UsageView["view"]>
            value={view.view}
            label={t("integration.usage.view.label")}
            options={views}
            hrefOf={(next) => hrefOf({ view: next })}
          />
          <PeriodControl period={view.period} onChange={(period) => change({ period })} />
          <p className="text-muted-foreground text-sm tabular-nums">
            {t("integration.usage.period.dates", dates)}
          </p>
        </div>
        {history && <p className="text-muted-foreground text-xs">{history}</p>}
        {notCounted.length > 0 && (
          <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span>{t("integration.usage.notCounted")}</span>
            <SpaceTilesOf spaceIds={notCounted} />
          </div>
        )}
      </div>
      {inactive && (
        <Alert role="note">
          <AlertDescription>{t("integration.usage.inactive")}</AlertDescription>
        </Alert>
      )}
      {view.view === "calls" ? (
        <CallJournal
          packageId={packageId}
          range={range}
          usage={usage.data}
          spaces={spaces}
          view={view}
          hrefOf={hrefOf}
          change={change}
          now={now}
          empty={empty}
        />
      ) : (
        <UsageSummary
          usage={usage}
          access={access}
          period={view.period}
          now={now}
          countsAgents={countsAgents}
          callsHref={(filter) => hrefOf({ view: "calls", ...filter })}
          empty={empty}
        />
      )}
    </div>
  );
}

function UsageSummary({
  usage: { data: usage, error },
  access,
  period,
  now,
  countsAgents,
  callsHref,
  empty,
}: {
  usage: ReturnType<typeof useIntegrationUsage>;
  access: ReturnType<typeof useIntegrationUnusedAccess>;
  period: UsagePeriod;
  now: number;
  countsAgents: boolean;
  callsHref: CallsHref;
  empty: ReactNode;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      {error ? (
        <ErrorState error={error} />
      ) : !usage ? (
        <Waiting className="flex flex-col gap-6">
          <UsageBody usage={undefined} period={period} now={now} callsHref={callsHref} />
        </Waiting>
      ) : (
        <UsageBody
          usage={usage}
          period={period}
          now={now}
          callsHref={callsHref}
          declaring={
            countsAgents
              ? access.isPending
                ? "pending"
                : access.data?.declaring_agents
              : undefined
          }
          empty={empty}
        />
      )}
      {access.error ? (
        <DetailSectionCard title={t("integration.usage.unused.unread")}>
          <ErrorState error={access.error} compact />
        </DetailSectionCard>
      ) : (
        access.data && <UnusedAccessCard access={access.data} />
      )}
    </>
  );
}

/** Why the period holds less than its length: the operator keeps less, or the history starts inside it. */
function historyText(
  t: TFunction,
  usage: IntegrationUsage | undefined,
  period: UsagePeriod,
  range: UsageRange,
): string | null {
  if (!usage?.calls_recorded_since) return null;
  const date = formatDateField(usage.calls_recorded_since, "date");
  if (usage.retention_days < USAGE_PERIOD_DAYS[period])
    return t("integration.usage.kept", { count: usage.retention_days, date });
  return new Date(usage.calls_recorded_since) > range.start
    ? t("integration.usage.recordedSince", { date })
    : null;
}

const PERIOD_LABELS: Record<UsagePeriod, string> = {
  "7d": "integration.usage.period.7d",
  "30d": "integration.usage.period.30d",
  "90d": "integration.usage.period.90d",
};

function PeriodControl({
  period,
  onChange,
}: {
  period: UsagePeriod;
  onChange: (period: UsagePeriod) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <ToggleGroup<UsagePeriod>
      aria-label={t("integration.usage.period.label")}
      className="bg-muted h-8 shrink-0 gap-0 rounded-md p-0.5"
      value={[period]}
      onValueChange={([next]) => next && onChange(next)}
    >
      {USAGE_PERIODS.map((value) => (
        <ToggleGroupItem
          key={value}
          value={value}
          className="data-pressed:bg-background h-7 px-2.5 text-sm"
        >
          {t(PERIOD_LABELS[value])}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

type CallsHref = (filter: Partial<UsageView>) => string;

/** The figures, then the chart and the tables, or `empty` in their place; `usage` undefined draws it all loading. */
function UsageBody({
  usage,
  period,
  now,
  callsHref,
  declaring,
  empty,
}: {
  usage: IntegrationUsage | undefined;
  period: UsagePeriod;
  now: number;
  callsHref: CallsHref;
  declaring?: number | "pending";
  empty?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  return (
    <>
      <UsageFigures usage={usage} callsHref={callsHref} declaring={declaring} />
      {usage?.totals.calls === 0 ? (
        <div className="bg-card rounded-lg border">{empty}</div>
      ) : (
        <>
          <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
            {usage ? (
              <DailyCallsChart
                key={period}
                days={usage.days}
                dayHref={(day) => callsHref({ day })}
              />
            ) : (
              <DailyCallsChartSkeleton />
            )}
          </DetailSectionCard>
          {/* Side by side once each table has its columns' full width, the space's included. */}
          <div className="@container">
            <div
              className={cn(
                "grid items-start gap-4",
                spanning
                  ? "@min-[1130px]:grid-cols-[minmax(0,596fr)_minmax(0,516fr)]"
                  : "@min-[1050px]:grid-cols-2",
              )}
            >
              <CallersCard usage={usage} callsHref={callsHref} now={now} />
              <ToolsCard usage={usage} callsHref={callsHref} />
            </div>
          </div>
        </>
      )}
    </>
  );
}

function UsageFigures({
  usage,
  callsHref,
  declaring,
}: {
  usage: IntegrationUsage | undefined;
  callsHref: CallsHref;
  declaring?: number | "pending";
}) {
  const { t } = useTranslation("settings");
  const waiting = {
    value: <SkeletonLine className="w-10" />,
    detail: <SkeletonLine className="w-24" />,
  };
  const totals = usage?.totals;
  const figures: {
    id: string;
    label: string;
    value: ReactNode;
    detail?: ReactNode;
    href?: string;
  }[] = [
    {
      id: "calls",
      label: t("integration.usage.figure.calls"),
      ...(totals
        ? {
            value: formatNumber(totals.calls),
            detail: changeText(t, totals.calls, usage.previous?.calls),
            href: totals.calls ? callsHref({}) : undefined,
          }
        : waiting),
    },
    {
      id: "failures",
      label: t("integration.usage.figure.failureRate"),
      ...(totals
        ? {
            value: totals.calls ? failureRate(totals) : "—",
            detail: totals.calls
              ? t("integration.usage.failures", {
                  count: totals.failed,
                  value: formatNumber(totals.failed),
                })
              : undefined,
            href: totals.failed ? callsHref({ failed: true }) : undefined,
          }
        : waiting),
    },
    {
      id: "agents",
      label: t("integration.usage.figure.activeAgents"),
      ...(totals
        ? {
            value: formatNumber(totals.active_agents),
            // Two facts, never « 4 sur 3 »: an agent that called may no longer declare it.
            detail:
              declaring === "pending"
                ? waiting.detail
                : declaring !== undefined &&
                  t("integration.usage.declaring", {
                    count: declaring,
                    value: formatNumber(declaring),
                  }),
          }
        : waiting),
    },
    {
      id: "duration",
      label: t("integration.usage.figure.medianDuration"),
      ...(totals
        ? {
            value:
              totals.median_duration_ms === null ? "—" : formatDuration(totals.median_duration_ms),
          }
        : { value: waiting.value }),
    },
  ];
  return (
    <dl className="bg-border grid grid-cols-2 gap-px overflow-hidden rounded-lg border lg:grid-cols-4">
      {figures.map(({ id, label, value, detail, href }) => (
        <OperationalStat
          key={id}
          label={label}
          // From the top: a detail that wraps would shift its figure out of line with the others.
          className="bg-card [&>*]:justify-start"
          target={href === undefined ? undefined : { to: href }}
          value={
            <>
              {value}
              <span className="text-muted-foreground block text-xs font-normal">{detail}</span>
            </>
          }
        />
      ))}
    </dl>
  );
}

/** Uncoloured where it is drawn: more calls is neither better nor worse. */
function changeText(t: TFunction, calls: number, before: number | undefined): string | undefined {
  if (before === undefined) return undefined;
  return before === 0
    ? t("integration.usage.change.fromNone")
    : t("integration.usage.change.rate", {
        change: formatPercent((calls - before) / before, { signDisplay: "exceptZero" }),
      });
}

/** The tab while the page loads, in the shape of the view its address opens on. */
export function IntegrationUsageSkeleton() {
  const { view, now, hrefOf } = useUsageView(useSpacesFor(NEED).targets);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Skeleton className="h-8 w-44" />
        <Skeleton className="h-8 w-56" />
        <SkeletonLine className="w-40 text-sm" />
      </div>
      {view.view === "calls" ? (
        <CallJournalSkeleton narrowed={isNarrowed(view)} />
      ) : (
        <UsageBody usage={undefined} period={view.period} now={now} callsHref={hrefOf} />
      )}
    </div>
  );
}
