// SPDX-License-Identifier: Apache-2.0

/**
 * The « Outils » tab's table: each row carries ONE status and ONE control, the « Disponible » switch,
 * or « Examiner » for a tool waiting for a decision. « Examiner » is the row's only way to the
 * review: the row itself is not a link, so each tool names one control per deed.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { DataTable, type DataColumn } from "../data-table";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { ScopeBadges, ToolName } from "../package-detail/package-tool-catalog";
import { rowActionsColumn } from "../row-actions-column";
import { orgToolStatusLabel, type ToolTableRow } from "./tool-labels";

/** The scopes a tool needs, and a mark on a callable one that declares none. */
function ScopesCell({
  row,
  namesAuth,
  onEditScopes,
}: {
  row: ToolTableRow;
  namesAuth: boolean;
  onEditScopes?: (name: string) => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-wrap gap-1.5">
      <ScopeBadges permissions={row.permissions} namesAuth={namesAuth} />
      {row.scopesUnknown &&
        (onEditScopes ? (
          <Button
            type="button"
            variant="link"
            className="text-warning h-auto p-0 text-xs"
            onClick={() => onEditScopes(row.name)}
            aria-label={t("integrationTools.withoutScopesEditTool", { name: row.name })}
            data-testid={`tool-scopes-undeclared-${row.name}`}
          >
            {t("integrationTools.scopes.undeclared")}
          </Button>
        ) : (
          <Badge
            variant="warning"
            className="font-normal"
            data-testid={`tool-scopes-undeclared-${row.name}`}
          >
            {t("integrationTools.scopes.undeclared")}
          </Badge>
        ))}
    </div>
  );
}

/** The row's one control: « Examiner » for a tool waiting, else the « Disponible » switch. */
function AvailableCell({
  row,
  decideReason,
  busy,
  onReview,
  onToggle,
}: {
  row: ToolTableRow;
  /** Why the reader cannot decide; absent when they can. */
  decideReason?: string;
  busy: boolean;
  onReview: (row: ToolTableRow) => void;
  onToggle: (row: ToolTableRow, checked: boolean) => void;
}) {
  const { t } = useTranslation("agents");
  if (row.status === "draft") return null;
  return (
    <DisabledReasonTooltip reason={decideReason}>
      {row.status === "pending" ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!!decideReason}
          onClick={() => onReview(row)}
          aria-label={t("integrationTools.review.openTool", { name: row.name })}
          data-testid={`tool-review-open-${row.name}`}
        >
          {t("integrationTools.review.open")}
        </Button>
      ) : (
        <Switch
          checked={row.block === null}
          disabled={!!decideReason || busy}
          onCheckedChange={(checked) => onToggle(row, checked)}
          aria-label={t("integrationTools.availableTool", { name: row.name })}
          data-testid={`tool-available-${row.name}`}
        />
      )}
    </DisabledReasonTooltip>
  );
}

export function ToolTable({
  rows,
  scoped,
  namesAuth,
  nameOf,
  decideReason,
  isBusy,
  onReview,
  onToggle,
  onEditScopes,
  rowActions,
}: {
  /** The rows the toolbar keeps. */
  rows: ToolTableRow[];
  /** The integration has an OAuth auth: each tool's scopes are a column. */
  scoped: boolean;
  namesAuth: boolean;
  nameOf: (userId: string) => string | null;
  decideReason?: string;
  isBusy: (name: string) => boolean;
  onReview: (row: ToolTableRow) => void;
  onToggle: (row: ToolTableRow, checked: boolean) => void;
  /** Opens a tool's scopes, for the draft's writer. */
  onEditScopes?: (name: string) => void;
  /** A row's « … » menu, when it has secondary deeds. */
  rowActions?: (row: ToolTableRow) => ReactNode;
}) {
  const { t } = useTranslation("agents");
  const columns: DataColumn<ToolTableRow>[] = [
    {
      id: "name",
      header: t("log.tool"),
      width: 160,
      narrowWidth: 120,
      elastic: true,
      identity: true,
      cell: (row) => <ToolName name={row.name} description={row.description} />,
    },
    ...(scoped
      ? [
          {
            id: "scopes",
            header: t("integrationTools.columns.scopes"),
            width: 140,
            narrowWidth: 110,
            elastic: true,
            cell: (row: ToolTableRow) => (
              <ScopesCell row={row} namesAuth={namesAuth} onEditScopes={onEditScopes} />
            ),
          } satisfies DataColumn<ToolTableRow>,
        ]
      : []),
    {
      id: "status",
      header: t("packageTools.status"),
      width: 150,
      narrowWidth: 120,
      cell: (row) => {
        const status = orgToolStatusLabel(row, t, nameOf);
        return (
          <div className="flex flex-col items-start gap-1">
            <Badge
              variant={status.tone}
              className="font-normal @lg/table:whitespace-nowrap"
              data-testid={`tool-status-${row.name}`}
            >
              {status.label}
            </Badge>
            {status.detail && (
              <span
                className="text-muted-foreground text-xs"
                data-testid={`tool-status-detail-${row.name}`}
              >
                {status.detail}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: "available",
      header: t("integrationTools.columns.available"),
      width: 120,
      control: true,
      cell: (row) => (
        <AvailableCell
          row={row}
          decideReason={decideReason}
          busy={isBusy(row.name)}
          onReview={onReview}
          onToggle={onToggle}
        />
      ),
    },
    ...(rowActions ? [rowActionsColumn(rowActions)] : []),
  ];

  return (
    <DataTable
      tableId="integration-tools"
      label={t("integrationTools.table.label")}
      columns={columns}
      rows={rows}
      rowKey={(row) => row.name}
    />
  );
}
