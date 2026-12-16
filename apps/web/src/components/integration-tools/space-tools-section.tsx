// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's tools in a space's Studio (Configuration › Outils): what the agents of this space
 * may call. The organization approves and blocks them, on the package's sheet; a space only
 * restricts. Whoever configures the integration here withdraws an allowed tool from this space (a
 * space block) and puts it back. « Tous les espaces » says where the decisions are taken, nothing
 * else.
 */

import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ArrowRight } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge, type BadgeProps } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { useSpaceToolBlocks, useToolPolicyView } from "../../hooks/use-integrations";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";
import { currentDefinition, toolKind } from "../../lib/org-tool-governance";
import { DataTable, type DataColumn } from "../data-table";
import { TOOL_KIND_LABEL } from "./tool-labels";

/** « Décidés par l'organisation », with the way to the sheet that decides when the reader opens it. */
export function OrganizationDecidesCallout({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  return (
    <Alert
      variant="info"
      role="note"
      data-testid="tool-space-callout"
      action={
        opens(packageId) ? (
          <Button
            variant="outline"
            size="sm"
            render={<Link to={sheet(packageId, { tab: "tools" })} />}
            data-testid="tool-space-manage"
          >
            {t("integrationTools.space.manage")}
            <ArrowRight aria-hidden />
          </Button>
        ) : undefined
      }
    >
      <AlertTitle>{t("integrationTools.space.calloutTitle")}</AlertTitle>
      <AlertDescription>{t("integrationTools.space.calloutDescription")}</AlertDescription>
    </Alert>
  );
}

interface SpaceToolStatus {
  tone: NonNullable<BadgeProps["variant"]>;
  label: string;
  /** Said under it in muted text. */
  detail: string | null;
}

/** What a tool is in this space, in ONE label. */
function spaceToolStatus(entry: ToolCatalogEntry, t: TFunction<"agents">): SpaceToolStatus {
  switch (entry.status) {
    case "pending":
      return entry.modified
        ? {
            tone: "warning",
            label: t("integrationTools.space.status.changed"),
            detail: t("integrationTools.space.status.suspended"),
          }
        : { tone: "warning", label: t("integrationTools.space.status.new"), detail: null };
    case "blocked":
      return entry.block_level === "space"
        ? { tone: "outline", label: t("integrationTools.space.status.withdrawn"), detail: null }
        : { tone: "failed", label: t("packageTools.reason.blockedByOrganization"), detail: null };
    case "missing":
      return { tone: "pending", label: t("integrationTools.status.missing"), detail: null };
    default:
      return { tone: "success", label: t("integrationTools.space.status.available"), detail: null };
  }
}

export function SpaceToolsSection({
  packageId,
  catalog,
  canConfigure,
}: {
  packageId: string;
  /** The integration's `tool_catalog` as this space reads it. */
  catalog: readonly ToolCatalogEntry[];
  /** `integrations:configure` here: the reader withdraws and puts back. */
  canConfigure: boolean;
}) {
  const { t } = useTranslation("agents");
  // The definitions the server lists, read for each tool's kind only.
  const policy = useToolPolicyView(packageId, false).data;
  const blocks = useSpaceToolBlocks(packageId);
  const count = (status: ToolCatalogEntry["status"]) =>
    catalog.filter((entry) => entry.status === status).length;
  const counts = [
    { key: "available", label: t("integrationTools.space.counts.available") },
    { key: "pending", label: t("integrationTools.space.counts.pending") },
    { key: "blocked", label: t("integrationTools.space.counts.blocked") },
  ] as const;

  const columns: DataColumn<ToolCatalogEntry>[] = [
    {
      id: "name",
      header: t("log.tool"),
      width: 160,
      narrowWidth: 120,
      elastic: true,
      identity: true,
      cell: (entry) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span
            className="text-foreground truncate font-mono text-sm font-medium"
            title={entry.name}
          >
            {entry.name}
          </span>
          {entry.description && (
            <span
              className="text-muted-foreground line-clamp-2 text-xs break-words"
              title={entry.description}
            >
              {entry.description}
            </span>
          )}
        </div>
      ),
    },
    {
      id: "kind",
      header: t("integrationTools.space.columns.kind"),
      width: 110,
      cell: (entry) =>
        policy ? (
          <span className="text-muted-foreground text-sm">
            {t(TOOL_KIND_LABEL[toolKind(currentDefinition(policy, entry.name))])}
          </span>
        ) : null,
    },
    {
      id: "status",
      header: t("integrationTools.space.columns.status"),
      width: 170,
      narrowWidth: 130,
      cell: (entry) => {
        const status = spaceToolStatus(entry, t);
        return (
          <div className="flex flex-col items-start gap-1">
            <Badge
              variant={status.tone}
              className="font-normal @lg/table:whitespace-nowrap"
              data-testid={`tool-space-status-${entry.name}`}
            >
              {status.label}
            </Badge>
            {status.detail && (
              <span className="text-muted-foreground text-xs">{status.detail}</span>
            )}
          </div>
        );
      },
    },
    ...(canConfigure
      ? [
          {
            id: "here",
            header: t("integrationTools.space.columns.here"),
            width: 120,
            control: true,
            cell: (entry: ToolCatalogEntry) =>
              entry.status === "available" ? (
                <Switch
                  checked
                  disabled={blocks.isBusy(entry.name)}
                  onCheckedChange={() => blocks.block(entry.name)}
                  aria-label={t("integrationTools.space.allowTool", { name: entry.name })}
                  data-testid={`tool-space-withdraw-${entry.name}`}
                />
              ) : entry.status === "blocked" && entry.block_level === "space" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="relative z-10"
                  disabled={blocks.isBusy(entry.name)}
                  onClick={() => blocks.unblock(entry.name)}
                  aria-label={t("integrationTools.space.restoreTool", { name: entry.name })}
                  data-testid={`tool-space-restore-${entry.name}`}
                >
                  {t("integrationTools.space.restore")}
                </Button>
              ) : null,
          } satisfies DataColumn<ToolCatalogEntry>,
        ]
      : []),
  ];

  return (
    <div className="flex flex-col gap-4" data-testid="tool-space-section">
      <OrganizationDecidesCallout packageId={packageId} />
      <dl className="grid grid-cols-3 gap-3" data-testid="tool-space-counts">
        {counts.map(({ key, label }) => (
          <div key={key} className="rounded-lg border p-3">
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{count(key)}</dd>
          </div>
        ))}
      </dl>
      {catalog.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("packageTools.empty")}</p>
      ) : (
        <DataTable
          tableId="integration-space-tools"
          label={t("integrationEditor.tabTools")}
          columns={columns}
          rows={[...catalog]}
          rowKey={(entry) => entry.name}
        />
      )}
    </div>
  );
}
