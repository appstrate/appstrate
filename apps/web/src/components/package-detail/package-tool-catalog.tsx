// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Wrench } from "lucide-react";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Badge } from "@appstrate/ui/components/badge";
import { DataTable, type DataColumn } from "../data-table";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { EmptyState, NoMatchState } from "../page-states";
import { rowActionsColumn } from "../row-actions-column";
import { useLocalListParams } from "../../lib/list-params";
import { matchesSearch } from "../../lib/strings";
import { isUsableToolStatus, type ToolCatalogEntry } from "../../lib/integration-tool-policy";
import {
  scopedAuthKeys,
  toolStatusBadge,
  toolStatusFilter,
  type ToolStatus,
} from "../../lib/tool-status";

type Permissions = Readonly<Record<string, readonly string[]>>;

/** What the table shows of a tool; a catalog without a space verdict leaves `status`, `origin`, `modified`, `block_level` out. */
export type PackageTool = Pick<ToolCatalogEntry, "name" | "description"> &
  Partial<Pick<ToolCatalogEntry, "origin" | "modified" | "block_level">> & {
    status?: ToolStatus;
    /** An available tool that acts in Appstrate with the reader's rights. */
    actsForReader?: boolean;
    permissions?: Permissions;
    /** Required scopes are unknown on an authenticated integration. */
    scopesUnknown?: boolean;
  };

/** The name, the description under it, and the tick when the catalog is a selection. */
function ToolNameCell({
  tool,
  selection,
  saved,
}: {
  tool: PackageTool;
  selection: { values: ReadonlySet<string>; onToggle: (name: string) => void } | undefined;
  /** The selection the catalog opened with. */
  saved: ReadonlySet<string>;
}) {
  const { t } = useTranslation("agents");
  const usable = isUsableToolStatus(tool.status);
  const selected = selection?.values.has(tool.name) ?? false;
  return (
    <div className="flex items-start gap-2">
      {selection && (
        <Checkbox
          className="mt-0.5"
          aria-label={t("packageTools.select", { name: tool.name })}
          checked={selected}
          // A tool of the saved selection stays toggleable, dropped or not, so it can be taken
          // back; an unusable one never selected cannot be added.
          disabled={!usable && !selected && !saved.has(tool.name)}
          onCheckedChange={() => selection.onToggle(tool.name)}
        />
      )}
      <ToolName name={tool.name} description={tool.description}>
        {!usable && selected && (
          <span className="text-warning text-xs" data-testid={`tool-warning-${tool.name}`}>
            {t("packageTools.unavailableSelected")}
          </span>
        )}
      </ToolName>
    </div>
  );
}

/** A tool's name, its description under it, and what a caller adds below. */
export function ToolName({
  name,
  description,
  children,
}: {
  name: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    // An address in a description gives way to the cell: `break-words` would keep its width.
    <div className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
      <span className="text-foreground font-mono text-sm font-medium">{name}</span>
      {description && (
        <span className="text-muted-foreground line-clamp-2 text-xs" title={description}>
          {description}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * One status badge, what it leaves out under it (the space it holds in, the date it went missing),
 * and, for an available tool whose listed definition moved, that signal.
 */
function ToolStatusCell({
  tool,
  listedAt,
  space,
  overrides,
}: {
  tool: PackageTool;
  listedAt: string | null | undefined;
  space: string;
  overrides?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const badge = toolStatusBadge(tool, listedAt, space, t);
  if (!badge) return overrides ?? null;
  return (
    <div className="flex flex-col items-start gap-1">
      <Badge
        variant={badge.tone}
        className="font-normal @lg/table:whitespace-nowrap"
        data-testid={`tool-status-${tool.name}`}
      >
        {badge.label}
      </Badge>
      {badge.detail && (
        <span className="text-muted-foreground text-xs" data-testid={`tool-reason-${tool.name}`}>
          {badge.detail}
        </span>
      )}
      {tool.actsForReader && (
        <span className="text-muted-foreground text-xs">{t("packageTools.actsForReader")}</span>
      )}
      {/* A signal only: the tool stays available, and nothing acknowledges it. */}
      {tool.status === "available" && tool.modified && (
        <span className="text-muted-foreground text-xs">{t("packageTools.modified")}</span>
      )}
      {overrides}
    </div>
  );
}

/** Each scope a pill; the auth is named when the catalog holds more than one. */
export function ScopeBadges({
  permissions,
  namesAuth,
}: {
  permissions: Permissions | undefined;
  namesAuth: boolean;
}) {
  return Object.entries(permissions ?? {}).flatMap(([auth, list]) =>
    list.map((scope, index) => (
      <Badge
        key={`${auth}:${index}:${scope}`}
        variant="secondary"
        className="max-w-full gap-1 font-mono font-normal"
        title={`${auth}: ${scope}`}
      >
        {namesAuth && <span className="text-muted-foreground shrink-0">{auth}</span>}
        <span className="truncate">{scope}</span>
      </Badge>
    )),
  );
}

function ToolPermissionsCell({ tool, namesAuth }: { tool: PackageTool; namesAuth: boolean }) {
  const { t } = useTranslation("agents");
  if (scopedAuthKeys([tool]).length === 0 && !tool.scopesUnknown) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      <ScopeBadges permissions={tool.permissions} namesAuth={namesAuth} />
      {tool.scopesUnknown && (
        <Badge variant="warning" className="font-normal">
          {t("packageTools.scopesUnknown")}
        </Badge>
      )}
    </div>
  );
}

/** One tool catalog for read-only package details and optional bundle selection. */
export function PackageToolCatalog({
  tools,
  selection,
  rowActions,
  overrides,
  listedAt,
  spaceName,
}: {
  /** The space the statuses are read in, named when it is not the reader's current one. */
  spaceName?: string;
  /** A row's « … » menu, where the reader acts on the tools. */
  rowActions?: (tool: PackageTool) => ReactNode;
  /** Under a tool's status, the spaces overriding it, where the statuses are the organization's. */
  overrides?: (tool: PackageTool) => ReactNode;
  tools: PackageTool[];
  /** When the server was last read, named by a « missing » tool's reason. */
  listedAt?: string | null;
  selection?: {
    values: ReadonlySet<string>;
    onToggle: (name: string) => void;
  };
}) {
  const { t } = useTranslation("agents");
  const space = spaceName ?? t("packageTools.thisSpace");
  // Read once: the selection as saved, before this session's toggles.
  const [saved] = useState<ReadonlySet<string>>(() => new Set(selection?.values));
  const authKeys = scopedAuthKeys(tools);
  const list = useLocalListParams();
  const auths = list.values("auth", authKeys);
  const status = toolStatusFilter(tools, list, t);
  const rows = tools.filter(
    (tool) =>
      matchesSearch(list.search, [tool.name, tool.description]) &&
      (auths.length === 0 || auths.some((key) => (tool.permissions?.[key]?.length ?? 0) > 0)) &&
      (status.values.length === 0 ||
        (tool.status !== undefined && status.values.includes(tool.status))),
  );
  const columns: DataColumn<PackageTool>[] = [
    {
      id: "name",
      header: t("log.tool"),
      width: 220,
      // On a phone the status stays on screen beside the name, not past a sideways scroll.
      narrowWidth: 124,
      elastic: true,
      cell: (tool) => <ToolNameCell tool={tool} selection={selection} saved={saved} />,
    },
    ...(status.present.length
      ? [
          {
            id: "status",
            header: t("packageTools.status"),
            hideHeader: true as const,
            // The longest label (« Bloqué par l’organisation ») on one line; it wraps when narrow.
            width: 216,
            narrowWidth: 112,
            cell: (tool: PackageTool) => (
              <ToolStatusCell
                tool={tool}
                listedAt={listedAt}
                space={space}
                overrides={overrides?.(tool)}
              />
            ),
          },
        ]
      : []),
    ...(authKeys.length || tools.some((tool) => tool.scopesUnknown)
      ? [
          {
            id: "permissions",
            header: t("packageTools.permissions"),
            width: 180,
            narrowWidth: 140,
            elastic: true as const,
            cell: (tool: PackageTool) => (
              <ToolPermissionsCell tool={tool} namesAuth={authKeys.length > 1} />
            ),
          },
        ]
      : []),
    ...(rowActions ? [rowActionsColumn(rowActions)] : []),
  ];
  const filters: FilterSpec[] = [
    ...status.filters,
    ...(authKeys.length
      ? [
          {
            id: "auth",
            label: t("packageTools.auth"),
            values: auths,
            options: authKeys.map((key) => ({ value: key, label: key })),
            onChange: list.setValues("auth"),
          },
        ]
      : []),
  ];

  return (
    <>
      <ListToolbar
        search={{
          value: list.search,
          onChange: list.setSearch,
          placeholder: t("packageTools.search"),
        }}
        filters={filters}
        onReset={list.reset}
      />
      <DataTable
        tableId="package-tools"
        label={t("manifest.tools")}
        columns={columns}
        rows={rows}
        rowKey={(tool) => tool.name}
        empty={
          tools.length ? (
            <NoMatchState message={t("packageTools.noMatch")} onReset={list.reset} />
          ) : (
            <EmptyState icon={Wrench} message={t("packageTools.empty")} compact />
          )
        }
      />
    </>
  );
}
