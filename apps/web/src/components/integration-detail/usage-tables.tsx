// SPDX-License-Identifier: Apache-2.0

/** Who called an integration over a period, and what was called on it. */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Users, Wrench } from "lucide-react";
import { Progress } from "@appstrate/ui/components/progress";
import { useAgentLinkInSpace } from "../../hooks/use-can-reach";
import type { IntegrationUsage } from "../../hooks/use-integration-usage";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { formatDateField, formatRelativeTime } from "../../lib/format-date";
import { formatDuration } from "../../lib/format-duration";
import { failureRate, formatNumber } from "../../lib/format-number";
import { INTEGRATED_TABLE_SURFACE } from "../../lib/table-surface";
import { DataTable, type DataColumn } from "../data-table";
import { DetailSectionCard } from "../detail-section-card";
import { useSpaceColumn } from "../space-column";
import { CellText } from "../table-cells";

type Caller = IntegrationUsage["callers"][number];
type Tool = IntegrationUsage["tools"][number];

/** A caller that is no named agent; an agent the reader may not be told about reads « Agents ». */
const CALLER_LABELS: Record<Caller["origin"], string> = {
  agent: "integration.usage.callers.agents",
  inline_run: "integration.usage.callers.inlineRuns",
  deleted_agent: "integration.usage.callers.deletedAgents",
  chat: "integration.usage.callers.chat",
  api: "integration.usage.callers.api",
};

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

/**
 * One row per caller and, across spaces, per space: an agent called from two of them has two.
 * `usage` is undefined while it loads, here and in {@link ToolsCard}.
 */
export function CallersCard({ usage, now }: { usage: IntegrationUsage | undefined; now: number }) {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const agentLink = useAgentLinkInSpace();
  const spaceColumn = useSpaceColumn<Caller>(spanning);
  const rows = usage?.callers ?? [];
  const nameOf = (row: Caller) => row.name ?? row.agent_package_id ?? t(CALLER_LABELS[row.origin]);
  const columns: DataColumn<Caller>[] = [
    {
      id: "caller",
      header: t("integration.usage.column.caller"),
      width: 150,
      elastic: true,
      cell: (row) => (
        <CellText strong title={nameOf(row)}>
          {nameOf(row)}
        </CellText>
      ),
    },
    ...spaceColumn,
    ...useCountColumns(rows),
    {
      id: "last",
      header: t("integration.usage.column.lastCall"),
      width: 128,
      align: "end",
      cell: (row) => (
        <CellText title={formatDateField(row.last_call_at)}>
          {formatRelativeTime(row.last_call_at, now, "short")}
        </CellText>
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
          row.agent_package_id ? agentLink(row.agent_package_id, row.spaceId) : undefined
        }
        rowLabel={nameOf}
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

const toolText = (row: Tool) =>
  row.tool_name ?? [row.method, row.host].filter((part) => part !== null).join(" ");

export function ToolsCard({ usage }: { usage: IntegrationUsage | undefined }) {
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
        isLoading={!usage}
      />
    </TableCard>
  );
}
