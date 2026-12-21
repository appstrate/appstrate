// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's « Utilisation »: what its recorded calls add up to over a period, in the space
 * or, in « Tous les espaces », over every space where the reader configures integrations.
 */

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChartColumn } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@appstrate/ui/components/toggle-group";
import {
  useIntegrationUnusedAccess,
  useIntegrationUsage,
  type IntegrationUsage,
  type UnusedAccess,
} from "../../hooks/use-integration-usage";
import { usePermissions } from "../../hooks/use-permissions";
import { usePanelQueryTab } from "../../hooks/use-query-tab";
import { useSpacesFor } from "../../hooks/use-space-action";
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
import { DetailSectionCard } from "../detail-section-card";
import { Waiting } from "../loading-skeletons";
import { OperationalStat } from "../operational-stat";
import { EmptyState, ErrorState } from "../page-states";
import { RoleLimitNotice } from "../role-limit-notice";
import { SkeletonLine } from "../skeleton-line";
import { SpaceTilesOf } from "../space-name";
import { DailyCallsChart, DailyCallsChartSkeleton } from "./daily-calls-chart";
import { UnusedAccessCard } from "./unused-access-card";
import { CallersCard, ToolsCard } from "./usage-tables";

const NEEDS = ["integrations:configure"];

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
  const { spanning, offered, targets } = useSpacesFor(
    { permission: "integrations:configure" },
    placedIn,
  );
  if (!ready || (spanning && !placedIn))
    return (
      <Waiting>
        <IntegrationUsageSkeleton />
      </Waiting>
    );
  if (!offered)
    return (
      <RoleLimitNotice refusal={{ refusal: "agents:detail.roleLimit.section", needs: NEEDS }} />
    );
  const covered = targets.map((space) => space.id);
  return (
    <UsageSummary
      packageId={packageId}
      inactive={!spanning && !active}
      covered={spanning && placedIn?.some((id) => !covered.includes(id)) ? covered : undefined}
      // The agents holding an access are agent content, asked where the reader reads some.
      readsAgents={
        targets.every((space) => space.permissions.includes("agents:read"))
          ? "all"
          : targets.some((space) => space.permissions.includes("agents:read"))
            ? "some"
            : "none"
      }
    />
  );
}

function UsageSummary({
  packageId,
  inactive,
  covered,
  readsAgents,
}: {
  packageId: string;
  inactive: boolean;
  /** The spaces the figures cover, when they leave some of the integration's out. */
  covered: readonly string[] | undefined;
  readsAgents: "all" | "some" | "none";
}) {
  const { t } = useTranslation("settings");
  const [period, setPeriod] = usePanelQueryTab<UsagePeriod>("period", ["30d", "7d", "90d"]);
  // Held while the tab is open: the bounds are in the query's key.
  const [now] = useState(() => Date.now());
  const range = usageRange(period, now, readerTimeZone());
  const { data: usage, error } = useIntegrationUsage(packageId, range);
  const access = useIntegrationUnusedAccess(packageId, readsAgents !== "none");
  const dates = {
    from: formatDay(range.start, "short", range.timeZone),
    to: formatDay(range.end, "short", range.timeZone),
  };
  const history = historyText(t, access.data, period, range);

  return (
    <div className="flex flex-col gap-6" data-testid="integration-usage">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <PeriodControl period={period} onChange={setPeriod} />
          <p className="text-muted-foreground text-sm tabular-nums">
            {t("integration.usage.period.dates", dates)}
          </p>
        </div>
        {history && <p className="text-muted-foreground text-xs">{history}</p>}
        {covered && (
          <div className="text-muted-foreground flex min-w-0 items-center gap-2 text-xs">
            <span className="shrink-0">{t("integration.usage.covered")}</span>
            <SpaceTilesOf spaceIds={covered} />
          </div>
        )}
      </div>
      {inactive && (
        <Alert role="note">
          <AlertDescription>{t("integration.usage.inactive")}</AlertDescription>
        </Alert>
      )}
      {error ? (
        <ErrorState error={error} />
      ) : !usage ? (
        <Waiting className="flex flex-col gap-6">
          <UsageBody usage={undefined} period={period} now={now} />
        </Waiting>
      ) : (
        <UsageBody
          usage={usage}
          period={period}
          now={now}
          declaring={
            // Where the reader reads the agents of some of the spaces only, the count is short.
            readsAgents === "all"
              ? access.isPending
                ? "pending"
                : access.data?.declaring_agents
              : undefined
          }
          empty={
            <EmptyState
              icon={ChartColumn}
              message={t("integration.usage.empty", dates)}
              hint={
                access.data?.calls_recorded_since
                  ? t("integration.usage.recordedSince", {
                      date: formatDateField(access.data.calls_recorded_since, "date"),
                    })
                  : t("integration.usage.emptyHint")
              }
            />
          }
        />
      )}
      {access.error ? (
        <DetailSectionCard title={t("integration.usage.unused.unread")}>
          <ErrorState error={access.error} compact />
        </DetailSectionCard>
      ) : (
        access.data && <UnusedAccessCard access={access.data} />
      )}
    </div>
  );
}

/** Why the period holds less than its length: the operator keeps less, or recording began inside it. */
function historyText(
  t: TFunction,
  access: UnusedAccess | undefined,
  period: UsagePeriod,
  range: UsageRange,
): string | null {
  if (!access?.calls_recorded_since) return null;
  const date = formatDateField(access.calls_recorded_since, "date");
  if (access.retention_days < USAGE_PERIOD_DAYS[period])
    return t("integration.usage.kept", { count: access.retention_days, date });
  return new Date(access.calls_recorded_since) > range.start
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

/** The figures, then the chart and the tables, or `empty` in their place; `usage` undefined draws it all loading. */
function UsageBody({
  usage,
  period,
  now,
  declaring,
  empty,
}: {
  usage: IntegrationUsage | undefined;
  period: UsagePeriod;
  now: number;
  declaring?: number | "pending";
  empty?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      <UsageFigures usage={usage} period={period} declaring={declaring} />
      {usage?.totals.calls === 0 ? (
        <div className="bg-card rounded-lg border">{empty}</div>
      ) : (
        <>
          <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
            {usage ? (
              <DailyCallsChart key={period} days={usage.days} />
            ) : (
              <DailyCallsChartSkeleton />
            )}
          </DetailSectionCard>
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <CallersCard usage={usage} now={now} />
            <ToolsCard usage={usage} />
          </div>
        </>
      )}
    </>
  );
}

function UsageFigures({
  usage,
  period,
  declaring,
}: {
  usage: IntegrationUsage | undefined;
  period: UsagePeriod;
  declaring?: number | "pending";
}) {
  const { t } = useTranslation("settings");
  const waiting = {
    value: <SkeletonLine className="w-10" />,
    detail: <SkeletonLine className="w-24" />,
  };
  const totals = usage?.totals;
  const figures: { id: string; label: string; value: ReactNode; detail?: ReactNode }[] = [
    {
      id: "calls",
      label: t("integration.usage.figure.calls"),
      ...(totals
        ? {
            value: formatNumber(totals.calls),
            detail: changeText(t, totals.calls, usage.previous?.calls, period),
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
      {figures.map(({ id, label, value, detail }) => (
        <OperationalStat
          key={id}
          label={label}
          // From the top: a detail that wraps would shift its figure out of line with the others.
          className="bg-card [&>div]:justify-start"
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
function changeText(
  t: TFunction,
  calls: number,
  before: number | undefined,
  period: UsagePeriod,
): string | undefined {
  if (before === undefined) return undefined;
  const days = USAGE_PERIOD_DAYS[period];
  return before === 0
    ? t("integration.usage.change.fromNone", { days })
    : t("integration.usage.change.rate", {
        days,
        change: formatPercent((calls - before) / before, { signDisplay: "exceptZero" }),
      });
}

/** The tab while the page loads, in its final shape. */
export function IntegrationUsageSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Skeleton className="h-8 w-56" />
        <SkeletonLine className="w-40 text-sm" />
      </div>
      <UsageBody usage={undefined} period="30d" now={0} />
    </div>
  );
}
