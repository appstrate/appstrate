// SPDX-License-Identifier: Apache-2.0

/** The calls « Utilisation » counts, one by one, newest first, under the filters its address holds. */

import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ArrowUpRight, ChartColumn } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useAgentLinkInSpace, useReachableSpaceLink } from "../../hooks/use-can-reach";
import {
  useFilteredUsage,
  useIntegrationCalls,
  type IntegrationCall,
  type IntegrationUsage,
} from "../../hooks/use-integration-usage";
import { useStudioPath } from "../../hooks/use-scope";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { runRest } from "../../lib/addresses";
import { agentChoices, isPackageId } from "../../lib/agent-filter";
import { formatDateField, formatDay, formatRelativeTime } from "../../lib/format-date";
import { formatDuration } from "../../lib/format-duration";
import { CALLER_LABELS, CALLERS_LABELS, resultLabel, toolText } from "../../lib/integration-calls";
import { isQueryInFlight } from "../../lib/query-state";
import { spaceLabel } from "../../lib/space-label";
import { SPACE_PARAM } from "../../lib/space-filter";
import { TOOLBAR_ACTION } from "../../lib/toolbar-button";
import { dayOfRange, type UsageRange } from "../../lib/usage-period";
import {
  callFilters,
  isNarrowed,
  NO_FILTER,
  type CallOrigin,
  type UsageView,
} from "../../lib/usage-view";
import { useColumnVisibility } from "../../stores/column-visibility-store";
import type { useSpacesFor } from "../../hooks/use-space-action";
import { DataTable, type DataColumn } from "../data-table";
import { DetailSectionCard } from "../detail-section-card";
import { KeysetListFooter, ListToolbar, type FilterSpec } from "../list-toolbar";
import { Waiting } from "../loading-skeletons";
import { ErrorState, NoMatchState } from "../page-states";
import { useSpaceColumn } from "../space-column";
import { SpaceTile } from "../space-name";
import { CellText } from "../table-cells";
import { DailyCallsChart, DailyCallsChartSkeleton } from "./daily-calls-chart";

export function CallJournal({
  packageId,
  range,
  usage,
  spaces,
  view,
  hrefOf,
  change,
  now,
  empty,
}: {
  packageId: string;
  range: UsageRange;
  /** The whole period's, which names what there is to filter on; undefined until it is read. */
  usage: IntegrationUsage | undefined;
  /** The spaces the calls may come from. */
  spaces: ReturnType<typeof useSpacesFor>["targets"];
  view: UsageView;
  hrefOf: (patch: Partial<UsageView>) => string;
  change: (patch: Partial<UsageView>) => void;
  now: number;
  /** For a period without a call. */
  empty: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const filters = callFilters(view);
  const counted = useFilteredUsage(packageId, range, filters);
  const calls = useIntegrationCalls(
    packageId,
    (view.day && dayOfRange(view.day, range)) || range,
    filters,
  );
  const rows = useMemo(() => calls.data?.pages.flatMap((page) => page.data) ?? [], [calls.data]);
  // Offline, a paused read has no answer either: it is still awaited.
  const waiting = isQueryInFlight(calls);
  const failed = calls.isError && !calls.data;
  const reset = () => change(NO_FILTER);

  const total = view.day
    ? counted.data?.days.find((day) => day.date === view.day)?.calls
    : counted.data?.totals.calls;

  const { columns, menu } = useColumnVisibility("integration-calls", useCallColumns(now));
  const callerOf = useCallerName();
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();

  return (
    <div className="flex flex-col gap-4">
      {/* The toolbar brings its own margin. */}
      <div className="-mb-3">
        <ListToolbar
          filters={useCallFilterSpecs({
            usage,
            days: (counted.data ?? usage)?.days,
            spaces,
            view,
            change,
          })}
          onReset={reset}
          columns={menu}
          actions={<AgentLink view={view} />}
        />
      </div>
      <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
        {counted.error ? (
          <ErrorState error={counted.error} compact />
        ) : counted.data ? (
          <DailyCallsChart
            key={view.period}
            compact
            days={counted.data.days}
            chosenDay={view.day}
            failedOnly={view.failed}
            dayHref={(date) => hrefOf({ day: date === view.day ? undefined : date })}
          />
        ) : (
          <Waiting>
            <DailyCallsChartSkeleton compact />
          </Waiting>
        )}
      </DetailSectionCard>
      <div>
        <div
          aria-busy={calls.isPlaceholderData || undefined}
          className={cn("transition-opacity", calls.isPlaceholderData && "opacity-60")}
        >
          <DataTable
            tableId="integration-calls"
            label={t("integration.usage.view.calls")}
            columns={columns}
            rows={rows}
            rowKey={(call) => String(call.id)}
            rowHref={(call) =>
              call.runId && call.agent_package_id
                ? linkInSpace(studio(runRest(call.agent_package_id, call.runId)), call.spaceId)
                : undefined
            }
            rowLabel={(call) =>
              t("integration.usage.journal.run", {
                name: callerOf(call),
                date: formatDateField(call.createdAt, "seconds"),
              })
            }
            isLoading={waiting}
            isError={failed}
            error={<ErrorState error={calls.error} compact />}
            empty={
              isNarrowed(view) ? (
                <NoMatchState message={t("integration.usage.journal.noMatch")} onReset={reset} />
              ) : (
                empty
              )
            }
          />
        </div>
        <KeysetListFooter
          query={calls}
          loaded={rows.length}
          // Read apart: a call recorded or purged between the two reads must not count under the list.
          total={
            total === undefined || calls.isPlaceholderData
              ? undefined
              : Math.max(total, rows.length)
          }
          ready={!waiting && !failed}
        />
      </div>
    </div>
  );
}

/** `narrowed`: the address holds a filter, so the filter row is open. */
export function CallJournalSkeleton({ narrowed }: { narrowed: boolean }) {
  const { t } = useTranslation("settings");
  const { columns } = useColumnVisibility("integration-calls", useCallColumns(0));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-52 max-w-full" />
        {narrowed && <Skeleton data-testid="filter-row-skeleton" className="h-8 w-96 max-w-full" />}
      </div>
      <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
        <DailyCallsChartSkeleton compact />
      </DetailSectionCard>
      <DataTable
        tableId="integration-calls"
        label={t("integration.usage.view.calls")}
        columns={columns}
        rows={[]}
        rowKey={(call) => String(call.id)}
        isLoading
      />
    </div>
  );
}

function useCallerName() {
  const { t } = useTranslation("settings");
  return (call: IntegrationCall) =>
    call.agent_name ?? call.agent_package_id ?? t(CALLER_LABELS[call.origin]);
}

function useCallColumns(now: number): DataColumn<IntegrationCall>[] {
  const { t } = useTranslation("settings");
  const callerOf = useCallerName();
  const spaceColumn = useSpaceColumn<IntegrationCall>(useSpansSpaces());
  return [
    {
      id: "date",
      header: t("integration.usage.column.date"),
      width: 172,
      cell: (call) => (
        <CellText
          className="text-foreground tabular-nums"
          title={formatRelativeTime(call.createdAt, now)}
        >
          {formatDateField(call.createdAt, "seconds")}
        </CellText>
      ),
    },
    {
      id: "origin",
      header: t("integration.usage.column.origin"),
      width: 150,
      elastic: true,
      cell: (call) => <CellText title={callerOf(call)}>{callerOf(call)}</CellText>,
    },
    ...spaceColumn,
    {
      id: "tool",
      header: t("integration.usage.column.tool"),
      width: 170,
      elastic: true,
      cell: (call) => (
        <CellText mono title={toolText(call)} className="text-foreground">
          {toolText(call)}
        </CellText>
      ),
    },
    {
      id: "result",
      header: t("integration.usage.column.result"),
      width: 208,
      cell: (call) => <CallResult call={call} />,
    },
    {
      id: "duration",
      header: t("integration.usage.column.duration"),
      width: 92,
      align: "end",
      cell: (call) => (
        <CellText className="tabular-nums">{formatDuration(call.duration_ms)}</CellText>
      ),
    },
    {
      id: "connection",
      header: t("integration.usage.column.connection"),
      width: 130,
      elastic: true,
      cell: (call) => (
        <CellText title={call.connection_label ?? undefined}>
          {call.connection_label ?? "—"}
        </CellText>
      ),
    },
  ];
}

function CallResult({ call }: { call: IntegrationCall }) {
  const { t } = useTranslation("settings");
  const label = resultLabel(call);
  const text = label ? t(label, { status: call.outcome }) : call.outcome;
  return (
    <span
      className="relative z-10 flex min-w-0 items-center gap-2 text-xs"
      title={text.includes(call.outcome) ? text : `${text} (${call.outcome})`}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          call.failed ? "bg-destructive" : "bg-primary",
        )}
      />
      <span className="truncate">{text}</span>
    </span>
  );
}

/** The page of the one agent the calls are narrowed to. */
function AgentLink({ view: { caller, spaces } }: { view: UsageView }) {
  const { t } = useTranslation("settings");
  const agentLink = useAgentLinkInSpace();
  const page =
    caller && isPackageId(caller)
      ? agentLink(caller, spaces.length === 1 ? spaces[0] : undefined)
      : undefined;
  if (!page) return null;
  return (
    <Button variant="outline" size="sm" className={TOOLBAR_ACTION} render={<Link to={page} />}>
      <ArrowUpRight />
      {t("integration.usage.journal.openAgent")}
    </Button>
  );
}

function useCallFilterSpecs({
  usage,
  days = [],
  spaces,
  view,
  change,
}: Pick<Parameters<typeof CallJournal>[0], "usage" | "spaces" | "view" | "change"> & {
  /** The period's, as the other filters count them. */
  days: IntegrationUsage["days"] | undefined;
}): FilterSpec[] {
  const { t } = useTranslation(["settings", "common"]);
  const { tool, caller, day } = view;

  const tools = new Set(usage?.tools.flatMap((row) => row.tool_name ?? []));
  if (tool) tools.add(tool);

  const dates = new Set(days.filter(({ calls }) => calls > 0).map(({ date }) => date));
  if (day) dates.add(day);

  const agents = new Map<string, string>();
  const origins = new Set<CallOrigin>();
  for (const row of usage?.callers ?? []) {
    if (row.agent_package_id) agents.set(row.agent_package_id, row.name ?? row.agent_package_id);
    else origins.add(row.origin);
  }
  const chosenAgent = caller && isPackageId(caller) ? caller : undefined;
  if (caller && !chosenAgent) origins.add(caller as CallOrigin);
  const callers = [
    ...agentChoices(
      [...agents].map(([id, name]) => ({ id, display_name: name, icon: null, color: null })),
      chosenAgent,
    ).map(({ id, label }) => ({ value: id, label })),
    ...[...origins].map((origin) => ({ value: origin, label: t(CALLERS_LABELS[origin]) })),
  ];

  return [
    {
      id: "failed",
      label: t("integration.usage.column.result"),
      single: true,
      values: view.failed ? ["true"] : [],
      options: [{ value: "true", label: t("integration.usage.journal.failedOnly") }],
      onChange: ([failed]) => change({ failed: failed !== undefined }),
    },
    ...(tools.size > 0
      ? [
          {
            id: "tool",
            label: t("integration.usage.column.tool"),
            single: true,
            values: tool ? [tool] : [],
            options: [...tools].map((name) => ({ value: name, label: name })),
            onChange: ([next]: string[]) => change({ tool: next }),
          },
        ]
      : []),
    ...(callers.length > 0
      ? [
          {
            id: "caller",
            label: t("integration.usage.column.caller"),
            single: true,
            values: caller ? [caller] : [],
            options: callers,
            onChange: ([next]: string[]) => change({ caller: next }),
          },
        ]
      : []),
    ...(spaces.length > 1
      ? [
          {
            id: SPACE_PARAM,
            label: t("common:spaceFilter.label"),
            values: [...view.spaces],
            options: spaces.map((space) => ({
              value: space.id,
              label: spaceLabel(space, t),
              icon: <SpaceTile space={space} />,
            })),
            onChange: (next: string[]) => change({ spaces: next }),
          },
        ]
      : []),
    // The chart's days, which a finger can hardly tell apart over ninety of them.
    {
      id: "day",
      label: t("integration.usage.journal.day"),
      single: true,
      values: day ? [day] : [],
      options: [...dates]
        .sort()
        .reverse()
        .map((date) => ({ value: date, label: formatDay(date, "long") })),
      onChange: ([next]) => change({ day: next }),
    },
  ];
}
