// SPDX-License-Identifier: Apache-2.0

/** Who called an integration over a period, and what was called on it. */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Users, Wrench } from "lucide-react";
import { Progress } from "@appstrate/ui/components/progress";
import { useCaller } from "../../hooks/use-caller";
import type { IntegrationUsage } from "../../hooks/use-integration-usage";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { formatDuration } from "../../lib/format-duration";
import { failureRate, formatNumber } from "../../lib/format-number";
import { toolText } from "../../lib/integration-calls";
import { INTEGRATED_TABLE_SURFACE } from "../../lib/table-surface";
import type { UsageView } from "../../lib/usage-view";
import { CallerIdentity, CallerPlaceholder } from "../caller-identity";
import { DataTable, type DataColumn } from "../data-table";
import { DetailSectionCard } from "../detail-section-card";
import { RelativeTime } from "../relative-time";
import { useSpaceColumn } from "../space-column";
import { CellText } from "../table-cells";

type CallerRow = IntegrationUsage["callers"][number];
type Tool = IntegrationUsage["tools"][number];

/** « Appels » (over a bar, its share of the busiest row's) and « Échecs », in both tables. */
function useCountColumns<T extends { calls: number; failed: number }>(
  rows: readonly T[],
): DataColumn<T>[] {
  const { t } = useTranslation("settings");
  const busiest = Math.max(1, ...rows.map((row) => row.calls));
  return [
    {
      id: "calls",
      header: t("integration.usage.figure.calls"),
      width: 104,
      align: "end",
      cell: (row) => (
        <div className="flex w-full flex-col items-end gap-1">
          <CellText className="text-foreground tabular-nums">{formatNumber(row.calls)}</CellText>
          <Progress aria-hidden className="h-1" max={busiest} value={row.calls} />
        </div>
      ),
    },
    {
      id: "failed",
      header: t("integration.usage.column.failed"),
      width: 92,
      align: "end",
      cell: (row) => (
        <CellText
          className="tabular-nums"
          title={t("integration.usage.failures", {
            count: row.failed,
            value: formatNumber(row.failed),
          })}
        >
          {failureRate(row)}
        </CellText>
      ),
    },
  ];
}

/** A card holding a table that shares its frame, and the rows the API counted without listing. */
function TableCard({
  title,
  icon,
  omitted,
  children,
}: {
  title: string;
  icon: typeof Users;
  omitted: number;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  return (
    <DetailSectionCard title={title} icon={icon} bodyClassName="p-0">
      {/* The card's body is ruled already: the table's own top rule goes under it. */}
      <div {...INTEGRATED_TABLE_SURFACE} className="-mt-px">
        {children}
      </div>
      {omitted > 0 && (
        <p className="text-muted-foreground px-3 py-2.5 text-xs">
          {t("integration.usage.omitted", { count: omitted, value: formatNumber(omitted) })}
        </p>
      )}
    </DetailSectionCard>
  );
}

interface CardProps {
  /** Undefined while it loads. */
  usage: IntegrationUsage | undefined;
  /** The calls narrowed to a row's. */
  callsHref: (filter: Partial<UsageView>) => string;
}

/** One row per caller and, across spaces, per space: an agent called from two of them has two. */
export function CallersCard({ usage, callsHref }: CardProps) {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const spaceColumn = useSpaceColumn<CallerRow>(spanning);
  const rows = usage?.callers ?? [];
  const callerOf = useCaller();
  const identityOf = (row: CallerRow) => callerOf({ ...row, agent_name: row.name }, row.calls);
  const columns: DataColumn<CallerRow>[] = [
    {
      id: "caller",
      header: t("integration.usage.column.caller"),
      width: 150,
      elastic: true,
      cell: (row) => <CallerIdentity caller={identityOf(row)} strong />,
      placeholder: <CallerPlaceholder />,
    },
    ...spaceColumn,
    ...useCountColumns(rows),
    {
      id: "last",
      header: t("integration.usage.column.lastCall"),
      width: 128,
      align: "end",
      cell: (row) => (
        <RelativeTime
          value={row.last_call_at}
          className="text-muted-foreground relative z-10 truncate text-xs"
        />
      ),
    },
  ];
  return (
    <TableCard
      title={t("integration.usage.callers.title")}
      icon={Users}
      omitted={usage?.callers_omitted ?? 0}
    >
      <DataTable
        tableId="integration-usage-callers"
        label={t("integration.usage.callers.title")}
        columns={columns}
        rows={rows}
        rowKey={(row) => `${row.spaceId} ${row.origin} ${row.agent_package_id ?? ""}`}
        rowHref={(row) =>
          callsHref({
            caller: row.agent_package_id ?? row.origin,
            spaces: spanning ? [row.spaceId] : [],
          })
        }
        rowLabel={(row) => identityOf(row).name}
        isLoading={!usage}
      />
    </TableCard>
  );
}

const TOOLS_WORDS = {
  tools: { title: "integration.usage.tools.title", column: "integration.usage.column.tool" },
  http: { title: "integration.usage.tools.http", column: "integration.usage.column.request" },
  mixed: { title: "integration.usage.tools.mixed", column: "integration.usage.column.toolRequest" },
} as const;

/** An integration called over HTTP names no tool: its rows are a method and a host. */
function toolsKind(rows: readonly Tool[]): keyof typeof TOOLS_WORDS {
  if (rows.every((row) => row.tool_name !== null)) return "tools";
  return rows.every((row) => row.tool_name === null) ? "http" : "mixed";
}

export function ToolsCard({ usage, callsHref }: CardProps) {
  const { t } = useTranslation("settings");
  const rows = usage?.tools ?? [];
  const words = TOOLS_WORDS[toolsKind(rows)];
  const columns: DataColumn<Tool>[] = [
    {
      id: "tool",
      header: t(words.column),
      width: 170,
      elastic: true,
      cell: (row) => (
        <CellText strong mono title={toolText(row)} className="text-xs">
          {toolText(row)}
        </CellText>
      ),
    },
    ...useCountColumns(rows),
    {
      id: "duration",
      header: t("integration.usage.figure.medianDuration"),
      width: 148,
      align: "end",
      cell: (row) => (
        <CellText className="tabular-nums">{formatDuration(row.median_duration_ms)}</CellText>
      ),
    },
  ];
  return (
    <TableCard
      title={t(words.title)}
      icon={words === TOOLS_WORDS.http ? ArrowUpRight : Wrench}
      omitted={usage?.tools_omitted ?? 0}
    >
      <DataTable
        tableId="integration-usage-tools"
        label={t(words.title)}
        columns={columns}
        rows={rows}
        rowKey={(row) => JSON.stringify([row.tool_name, row.method, row.host])}
        // The calls are filtered by tool, never by request: a row over HTTP leads nowhere.
        rowHref={(row) => (row.tool_name === null ? undefined : callsHref({ tool: row.tool_name }))}
        rowLabel={toolText}
        isLoading={!usage}
      />
    </TableCard>
  );
}
