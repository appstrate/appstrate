// SPDX-License-Identifier: Apache-2.0

/** The calls « Utilisation » counts, one by one, newest first, under the filters its address holds. */

import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ArrowUpRight, ChartColumn } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import {
  useIntegrationCalls,
  useIntegrationUsage,
  type IntegrationCall,
  type IntegrationUsage,
} from "../../hooks/use-integration-usage";
import { useCaller } from "../../hooks/use-caller";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useUrlModal } from "../../hooks/use-url-modal";
import { agentChoices, isPackageId } from "../../lib/agent-filter";
import { formatDateField, formatDay, formatRelativeTime } from "../../lib/format-date";
import { formatDuration } from "../../lib/format-duration";
import { toolText } from "../../lib/integration-calls";
import { isQueryInFlight } from "../../lib/query-state";
import { spaceLabel } from "../../lib/space-label";
import { SPACE_PARAM } from "../../lib/space-filter";
import { TOOLBAR_ACTION } from "../../lib/toolbar-button";
import type { UsageRange } from "../../lib/usage-period";
import {
  CALL_PARAM,
  callFilters,
  isNarrowed,
  NO_FILTER,
  type CallOrigin,
  type UsageView,
} from "../../lib/usage-view";
import { useColumnVisibility } from "../../stores/column-visibility-store";
import type { useSpacesFor } from "../../hooks/use-space-action";
import { ActorLabel } from "../actor-label";
import { CallResult } from "../call-detail";
import { CallerIdentity, CallerPlaceholder } from "../caller-identity";
import { DataTable, type DataColumn } from "../data-table";
import { DetailSectionCard } from "../detail-section-card";
import { KeysetListFooter, ListToolbar, type FilterSpec } from "../list-toolbar";
import { Waiting } from "../loading-skeletons";
import { ErrorState, NoMatchState } from "../page-states";
import { useSpaceColumn } from "../space-column";
import { SpaceTile } from "../space-name";
import { CellEmpty, CellText } from "../table-cells";
import { CallPanel } from "./call-panel";
import { DailyCallsChart, DailyCallsChartSkeleton } from "./daily-calls-chart";

export function CallJournal({
  packageId,
  range,
  callsRange,
  usage,
  spaces,
  view,
  hrefOf,
  change,
  empty,
}: {
  packageId: string;
  range: UsageRange;
  /** The chosen day's, else the period's. */
  callsRange: UsageRange;
  /** The whole period's, which names what there is to filter on; undefined until it is read. */
  usage: IntegrationUsage | undefined;
  /** The spaces the calls may come from. */
  spaces: ReturnType<typeof useSpacesFor>["targets"];
  view: UsageView;
  hrefOf: (patch: Partial<UsageView>) => string;
  change: (patch: Partial<UsageView>) => void;
  /** For a period without a call. */
  empty: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const filters = callFilters(view);
  const counted = useIntegrationUsage(packageId, range, filters);
  const calls = useIntegrationCalls(packageId, callsRange, filters);
  const rows = useMemo(() => calls.data?.pages.flatMap((page) => page.data) ?? [], [calls.data]);
  // Offline, a paused read has no answer either: it is still awaited.
  const waiting = isQueryInFlight(calls);
  const failed = calls.isError && !calls.data;
  const reset = () => change(NO_FILTER);

  const total = view.day
    ? counted.data?.days.find((day) => day.date === view.day)?.calls
    : counted.data?.totals.calls;

  const { columns, menu } = useColumnVisibility("integration-calls", useCallColumns());
  const callerOf = useCaller();
  const panel = useUrlModal(CALL_PARAM);

  return (
    <div>
      <ListToolbar
        filters={useCallFilterSpecs({
          // Unread, the period leaves its filters to what the narrowed calls hold.
          usage: usage ?? counted.data,
          days: (counted.data ?? usage)?.days,
          spaces,
          view,
          change,
        })}
        onReset={reset}
        columns={menu}
        actions={<AgentLink view={view} />}
      />
      <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
        {counted.data ? (
          <DailyCallsChart
            compact
            days={counted.data.days}
            totals={counted.data.totals}
            chosenDay={view.day}
            failedOnly={view.failed}
            dayHref={(date) => hrefOf({ day: date === view.day ? undefined : date })}
          />
        ) : counted.error ? (
          <ErrorState error={counted.error} compact />
        ) : (
          <Waiting>
            <DailyCallsChartSkeleton compact />
          </Waiting>
        )}
      </DetailSectionCard>
      <div className="mt-4">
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
            rowAction={(call) => panel.open(String(call.id))}
            rowLabel={(call) =>
              t("integration.usage.journal.open", {
                name: callerOf(call).name,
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
      <CallPanel packageId={packageId} rows={rows} />
    </div>
  );
}

export function CallJournalSkeleton() {
  const { t } = useTranslation("settings");
  const { columns } = useColumnVisibility("integration-calls", useCallColumns());
  return (
    <div>
      <Skeleton className="mb-3 h-8 w-52 max-w-full" />
      <DetailSectionCard title={t("integration.usage.chart.title")} icon={ChartColumn}>
        <DailyCallsChartSkeleton compact />
      </DetailSectionCard>
      <div className="mt-4">
        <DataTable
          tableId="integration-calls"
          label={t("integration.usage.view.calls")}
          columns={columns}
          rows={[]}
          rowKey={(call) => String(call.id)}
          isLoading
        />
      </div>
    </div>
  );
}

function useCallColumns(): DataColumn<IntegrationCall>[] {
  const { t } = useTranslation("settings");
  const now = useNowTick();
  const callerOf = useCaller();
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
      id: "caller",
      header: t("integration.usage.column.caller"),
      width: 150,
      elastic: true,
      cell: (call) => <CallerIdentity caller={callerOf(call)} />,
      placeholder: <CallerPlaceholder />,
    },
    {
      id: "actor",
      header: t("integration.usage.column.actor"),
      width: 132,
      cell: (call) =>
        call.actor_name ? (
          <ActorLabel
            actor_type={call.actor_type}
            actor_name={call.actor_name}
            className="text-muted-foreground relative z-10 text-xs"
          />
        ) : (
          <CellEmpty />
        ),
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

/** The page of the one agent the calls are narrowed to. */
function AgentLink({ view: { caller, spaces } }: { view: UsageView }) {
  const { t } = useTranslation("settings");
  const pagePath = usePackagePagePath();
  const page =
    caller &&
    isPackageId(caller) &&
    pagePath("agent", caller, spaces.length === 1 ? spaces[0] : undefined);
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
  const callerOf = useCaller();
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
    ).map(({ id, label }) => ({
      value: id,
      label,
      icon: callerOf({ origin: "agent", agent_package_id: id, agent_name: label }).icon,
    })),
    ...[...origins].map((origin) => {
      const { name, icon } = callerOf({ origin, agent_package_id: null, agent_name: null }, 2);
      return { value: origin, label: name, icon };
    }),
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
