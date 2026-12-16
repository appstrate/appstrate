// SPDX-License-Identifier: Apache-2.0

/**
 * One group of the « Outils » tab (Lecture seule, Écriture, Destructif): its heading with its
 * counts, then a table whose rows carry ONE status and ONE control: the « Autorisé » switch, or
 * « Examiner » for a tool waiting for a decision. A long group shows its first rows and the way to
 * the others. « Examiner » is the row's only way to the review: the row itself is not a link, so
 * each tool names one control per deed.
 */

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { DataTable, type DataColumn } from "../data-table";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { rowActionsColumn } from "../row-actions-column";
import { isAuthorized, type ToolKind } from "../../lib/org-tool-governance";
import { orgToolStatusLabel, TOOL_KIND_LABEL, type ToolTableRow } from "./tool-labels";

/** How many rows a group shows before « Afficher les N autres ». */
const GROUP_PREVIEW_ROWS = 5;

/** The scopes a tool needs, each a chip; the auth is named when the catalog holds more than one. */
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
  const scopes = Object.entries(row.permissions ?? {}).flatMap(([auth, list]) =>
    list.map((scope, index) => ({ auth, scope, key: `${auth}:${index}:${scope}` })),
  );
  return (
    <div className="flex flex-wrap gap-1.5">
      {scopes.map(({ auth, scope, key }) => (
        <Badge
          key={key}
          variant="secondary"
          className="max-w-full gap-1 font-mono font-normal"
          title={`${auth}: ${scope}`}
        >
          {namesAuth && <span className="text-muted-foreground shrink-0">{auth}</span>}
          <span className="truncate">{scope}</span>
        </Badge>
      ))}
      {row.scopesUnknown &&
        (onEditScopes ? (
          <Button
            type="button"
            variant="link"
            className="text-warning relative z-10 h-auto p-0 text-xs"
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
  if (row.status === "pending") {
    return (
      <DisabledReasonTooltip reason={decideReason}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="relative z-10"
          disabled={!!decideReason}
          onClick={() => onReview(row.name)}
          aria-label={t("integrationTools.review.openTool", { name: row.name })}
          data-testid={`tool-review-open-${row.name}`}
        >
          {t("integrationTools.review.open")}
        </Button>
      </DisabledReasonTooltip>
    );
  }
  return (
    <DisabledReasonTooltip reason={decideReason}>
      <Switch
        checked={row.block === null && row.status !== "blocked"}
        disabled={!!decideReason || busy}
        onCheckedChange={(checked) => onToggle(row, checked)}
        aria-label={t("integrationTools.authorizeTool", { name: row.name })}
        data-testid={`tool-authorized-${row.name}`}
      />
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
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, GROUP_PREVIEW_ROWS);
  const hidden = rows.length - shown.length;
  const authorized = rows.filter(isAuthorized).length;
  const headingId = `tool-group-${kind}`;
  const columns: DataColumn<ToolTableRow>[] = [
    {
      id: "name",
      header: t("log.tool"),
      width: 160,
      narrowWidth: 120,
      elastic: true,
      identity: true,
      cell: (row) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-foreground truncate font-mono text-sm font-medium" title={row.name}>
            {row.name}
          </span>
          {row.description && (
            <span
              className="text-muted-foreground line-clamp-2 text-xs break-words"
              title={row.description}
            >
              {row.description}
            </span>
          )}
        </div>
      ),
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
        rows={shown}
        rowKey={(row) => row.name}
      />
      {hidden > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setExpanded(true)}
          data-testid={`tool-group-${kind}-more`}
        >
          {t("integrationTools.group.showMore", { count: hidden })}
        </Button>
      )}
    </section>
  );
}
