// SPDX-License-Identifier: Apache-2.0

/**
 * One group of the « Outils » tab (Lecture seule, Écriture, Destructif): its heading with its
 * counts, then a table whose rows carry ONE status and ONE control: the « Autorisé » switch, or
 * « Examiner » for a tool waiting for a decision. « Examiner » is the row's only way to the review:
 * the row itself is not a link, so each tool names one control per deed.
 */

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ToolKind } from "@appstrate/core/integration";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { DataTable, type DataColumn } from "../data-table";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { ScopeBadges, ToolName } from "../package-detail/package-tool-catalog";
import { rowActionsColumn } from "../row-actions-column";
import { orgToolStatusLabel, TOOL_KIND_LABEL, type ToolTableRow } from "./tool-labels";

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

/** The row's one control: « Examiner » for a tool waiting, else the « Autorisé » switch. */
function AuthorizedCell({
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
  onReview: (name: string) => void;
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
          onClick={() => onReview(row.name)}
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
          aria-label={t("integrationTools.authorizeTool", { name: row.name })}
          data-testid={`tool-authorized-${row.name}`}
        />
      )}
    </DisabledReasonTooltip>
  );
}

export function ToolGroupTable({
  kind,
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
  kind: ToolKind;
  /** The group's rows the toolbar keeps. */
  rows: ToolTableRow[];
  /** The integration has an OAuth auth: each tool's scopes are a column. */
  scoped: boolean;
  namesAuth: boolean;
  nameOf: (userId: string) => string | null;
  decideReason?: string;
  isBusy: (name: string) => boolean;
  onReview: (name: string) => void;
  onToggle: (row: ToolTableRow, checked: boolean) => void;
  /** Opens a tool's scopes, for the draft's writer. */
  onEditScopes?: (name: string) => void;
  /** A row's « … » menu, when it has secondary deeds. */
  rowActions?: (row: ToolTableRow) => ReactNode;
}) {
  const { t } = useTranslation("agents");
  const headingId = useId();
  const authorized = rows.filter((row) => row.status === "available").length;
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
      id: "authorized",
      header: t("integrationTools.columns.authorized"),
      width: 120,
      control: true,
      cell: (row) => (
        <AuthorizedCell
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
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid={`tool-group-${kind}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 id={headingId} className="text-sm font-medium">
          {t(TOOL_KIND_LABEL[kind])}
        </h3>
        <p className="text-muted-foreground text-xs" data-testid={`tool-group-${kind}-counts`}>
          {t("integrationTools.group.counts", { count: rows.length, authorized })}
        </p>
      </div>
      <DataTable
        tableId="integration-tools"
        label={t(TOOL_KIND_LABEL[kind])}
        columns={columns}
        rows={rows}
        rowKey={(row) => row.name}
      />
    </section>
  );
}
