// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ActivateIntegrationButton } from "../activate-integration-button";
import { PackageVersionSelect } from "../package-version-select";
import { matchesSearch } from "../../lib/strings";
import { useLocalListParams } from "../../lib/list-params";
import {
  usePackageList,
  useSkillWeights,
  type PackageType,
  type SkillWeight,
} from "../../hooks/use-packages";
import { formatCompactTokens } from "@appstrate/ui/context-window";
import type { ImportedPackage } from "../../hooks/use-mutations";
import { ImportModal } from "../import-modal";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Button } from "@appstrate/ui/components/button";
import {
  ShieldCheck,
  AlertTriangle,
  ArrowUpRight,
  Plus,
  SearchX,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react";
import { ListToolbar } from "../list-toolbar";
import { Badge } from "@appstrate/ui/components/badge";
import { EmptyState, EmptyStateAction, ErrorState, NoMatchState } from "../page-states";
import type { ResourceEntry } from "./types";
import { caretRange, isPlatformEntry } from "./utils";
import { useSkillLoadingColumns } from "./skill-loading-columns";
import { IntegrationToolPicker } from "./integration-tool-picker";
import { useIntegrationDetail } from "../../hooks/use-integrations";
import {
  API_ACCESS_LABEL_KEYS,
  apiAccessLevel,
  apiAccessProblem,
  withoutUnusedApiAccess,
} from "../../lib/api-access";
import { DropdownMenuLinkItem } from "@appstrate/ui/components/dropdown-menu";
import { TableRowActions } from "../table-row-actions";
import { FormModal } from "../form-modal";
import { Waiting } from "../loading-skeletons";
import { Modal } from "../modal";
import { PageActionsMenu } from "../page-actions-menu";
import { DataTable, type DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { CellEmpty, CellPlaceholder, CellText } from "../table-cells";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { rowSpace } from "../../lib/across-spaces";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useSpaceLink } from "../../hooks/use-current-space";
import { deedEntry, spacesDeed } from "../space-deed";
import type { StepChoiceSpace } from "../space-step-dialog";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpacesFor } from "../../hooks/use-space-action";
import { packagePermission } from "@appstrate/core/permissions";
import { selectsPlatformLog } from "@appstrate/core/integration";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";

/** The version select's box, which the loading rows hold. */
const VERSION_SELECT = "h-8 w-[100px] text-xs";

export type CatalogItem = NonNullable<ReturnType<typeof usePackageList>["data"]>[number];

/**
 * An agent's skills or integrations: ONLY what the agent uses, in a table, and
 * the list's one "Actions" menu to add or import.
 *
 * The rows are the dependencies, in a `DataTable`, each with its version
 * and, for a skill, when a run loads it and its weight; for an integration, the
 * tools it allows summed up in one line; changing those opens a modal, from the
 * row's "…" menu. Adding opens the catalogue in a modal too.
 */
export function ResourceSection({
  type,
  title,
  emptyLabel,
  selectedEntries,
  onChange,
  homeSpaceId,
}: {
  type: PackageType;
  title: string;
  emptyLabel: string;
  selectedEntries: ResourceEntry[];
  onChange: (update: (prev: ResourceEntry[]) => ResourceEntry[]) => void;
  /**
   * The agent's home space: its approvals and blocks are the ones a save judges against, read
   * where the integration is placed there; elsewhere the row's own space reads it.
   */
  homeSpaceId: string | null;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  // The picker offers the index, what the working space runs (in « Tous les espaces », any space
  // the reader reaches: the definition is the same everywhere). A declared dependency resolves
  // org-wide (RBAC §6.9), so one outside the index stays listed below.
  const spanning = useSpansSpaces();
  const { data: items, isLoading, error } = usePackageList(type, spanning);
  // Without the type's read the catalog never loads: the declared
  // entries are then all this section knows, listed by id.
  const canReadCatalog = useSpacesFor({ permission: packagePermission(type, "read") }).offered;
  const catalogUnreadable = t(
    spanning ? "editor.catalogUnreadableAcross" : "editor.catalogUnreadable",
  );
  const workingSpaceId = useCurrentSpaceId();
  const linkInSpace = useSpaceLink();
  const packagePage = usePackagePagePath();
  const readSpace = (item: CatalogItem | undefined) =>
    spanning ? rowSpace(item?.space_ids, workingSpaceId) : undefined;
  const write = packagePermission(type, "write");
  const writers = useSpacesFor({ permission: write });
  const [importSpaces, setImportSpaces] = useState<readonly StepChoiceSpace[] | null>(null);
  const importDeed = spacesDeed(writers.targets, setImportSpaces);
  const [picking, setPicking] = useState(false);
  const [toolsId, setToolsId] = useState<string | null>(null);
  const toolsEntry = selectedEntries.find((entry) => entry.id === toolsId);
  const isIntegration = type === "integration";

  // A declared dependency the catalog does not return: an integration that is no
  // longer active here (switched off since), or a skill that is simply not
  // placed here. Either way it must stay VISIBLE — it is in the manifest and
  // the run-time gate will reject it (`integration_not_active` /
  // `missing_skill`), so hiding it makes the editor claim the agent declares
  // less than it does.
  const missing = useMemo(() => {
    if (canReadCatalog && !items) return new Set<string>();
    const present = new Set((items ?? []).map((i) => i.id));
    return new Set(selectedEntries.map((e) => e.id).filter((id) => !present.has(id)));
  }, [canReadCatalog, items, selectedEntries]);
  const byId = new Map((items ?? []).map((item) => [item.id, item] as const));
  // A read of a package in a space it is not placed in is a 404: the policy's space only serves a
  // row that proves it carries it.
  const toolsItem = toolsEntry ? byId.get(toolsEntry.id) : undefined;
  const toolsSpaceId = toolsEntry
    ? homeSpaceId && toolsItem?.space_ids?.includes(homeSpaceId)
      ? homeSpaceId
      : readSpace(toolsItem)
    : undefined;

  // A declared range is read only where the catalogue lists the skill.
  const skillWeights = useSkillWeights(
    isIntegration
      ? []
      : selectedEntries.flatMap(({ id, version = "*" }) => {
          const item = byId.get(id);
          return item ? [{ id, version, spaceId: readSpace(item) }] : [];
        }),
  );
  const weightOf = (id: string) => skillWeights.get(id) ?? (isLoading ? "loading" : "unknown");
  const skillLoadingColumns = useSkillLoadingColumns({
    weightOf,
    onChange: (next) => replaceEntry(next.id, next),
  });

  const updateVersion = (id: string, version: string) =>
    onChange((prev) => prev.map((e) => (e.id === id ? { ...e, version } : e)));

  const replaceEntry = (id: string, next: ResourceEntry) =>
    onChange((prev) => prev.map((e) => (e.id === id ? next : e)));

  const remove = (id: string) => onChange((prev) => prev.filter((e) => e.id !== id));

  const add = (ids: string[]) =>
    onChange((prev) => [
      ...prev,
      ...ids
        .filter((id) => !prev.some((e) => e.id === id))
        .map((id) => {
          const item = byId.get(id);
          return { id, version: item?.version ? caretRange(item.version) : "*" };
        }),
    ]);

  /** An imported package becomes a dependency, pinned to the version it was imported at. */
  const addImported = ({ packageId, version }: ImportedPackage) => {
    if (!version) return;
    onChange((prev) =>
      prev.some((e) => e.id === packageId)
        ? prev
        : [...prev, { id: packageId, version: caretRange(version) }],
    );
  };

  const toolsSummary = (entry: ResourceEntry) =>
    entry.tools === undefined
      ? t("editor.toolsDefault")
      : entry.tools === "*"
        ? t("editor.toolsAll")
        : entry.tools.length === 0
          ? t("editor.toolsNone")
          : entry.tools.join(", ");

  // Unlisted because it is inactive or absent here, not because the catalogue is unreadable.
  const isFlagged = (entry: ResourceEntry) => canReadCatalog && missing.has(entry.id);
  const platformLacksLog = selectedEntries.some(
    (entry) => isPlatformEntry(entry) && !isFlagged(entry) && !selectsPlatformLog([entry]),
  );

  const toolsColumn: DataColumn<ResourceEntry> = {
    id: "tools",
    header: t("editor.resourceTools"),
    width: 168,
    elastic: true,
    cell: (entry) => {
      if (missing.has(entry.id)) return <CellEmpty />;
      const summary = toolsSummary(entry);
      return (
        <div className="min-w-0">
          <CellText title={summary}>{summary}</CellText>
          {entry.api_access && (
            // Its own line: a long tool list is cut off.
            <CellText>{t(API_ACCESS_LABEL_KEYS[apiAccessLevel(entry.api_access)])}</CellText>
          )}
        </div>
      );
    },
  };

  const columns: DataColumn<ResourceEntry>[] = [
    {
      id: "name",
      header: t("list.column.name"),
      width: 160,
      narrowWidth: 130,
      elastic: true,
      placeholder: <CellPlaceholder twoLines />,
      cell: (entry) => {
        const item = byId.get(entry.id);
        const name = item?.name || entry.id;
        return (
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <CellText strong title={name}>
                {name}
              </CellText>
              {item?.source === "system" && (
                <ShieldCheck className="text-muted-foreground size-3.5 shrink-0" />
              )}
            </span>
            {isFlagged(entry) ? (
              <span className="text-destructive inline-flex items-center gap-1 text-xs">
                <AlertTriangle className="size-3.5 shrink-0" />
                {t(
                  isIntegration
                    ? spanning
                      ? "editor.integrationInactiveAcross"
                      : "editor.integrationInactive"
                    : spanning
                      ? "editor.dependencyMissingAcross"
                      : "editor.dependencyMissing",
                )}
              </span>
            ) : (
              item?.description && <CellText title={item.description}>{item.description}</CellText>
            )}
          </div>
        );
      },
    },
    {
      id: "version",
      header: t("run.infoVersion"),
      width: 124,
      control: true,
      placeholder: <Skeleton className={VERSION_SELECT} />,
      cell: (entry) => {
        if (isFlagged(entry)) {
          // It switches it on in the working space, which a page spanning spaces does not name.
          return isIntegration && !spanning && <ActivateIntegrationButton packageId={entry.id} />;
        }
        if (missing.has(entry.id)) return <CellText mono>{entry.version ?? "*"}</CellText>;
        return (
          <PackageVersionSelect
            type={type}
            packageId={entry.id}
            spaceId={readSpace(byId.get(entry.id))}
            value={entry.version ?? "*"}
            onChange={(v) => updateVersion(entry.id, v)}
            toOption={(version) => ({
              value: caretRange(version),
              label: caretRange(version),
            })}
            className={VERSION_SELECT}
            aria-label={t("editor.resourceVersion", { name: entry.id })}
          />
        );
      },
    },
    ...(isIntegration ? [toolsColumn] : skillLoadingColumns),
    rowActionsColumn<ResourceEntry>((entry) => {
      const name = byId.get(entry.id)?.name || entry.id;
      const page = packagePage(type, entry.id);
      return (
        <TableRowActions
          menuLabel={t("editor.rowActions", { name })}
          actions={[
            {
              id: "tools",
              label: t("editor.toolsEdit"),
              icon: Wrench,
              onSelect: () => setToolsId(entry.id),
              hidden: !isIntegration || missing.has(entry.id),
            },
            {
              id: "remove",
              label: t("common:btn.remove"),
              icon: Trash2,
              onSelect: () => remove(entry.id),
              destructive: true,
              hidden: isPlatformEntry(entry),
            },
          ]}
        >
          {page && (
            <DropdownMenuLinkItem
              render={
                <Link
                  to={linkInSpace(page, readSpace(byId.get(entry.id)))}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              <ArrowUpRight />
              {t("editor.resourceOpen", { name })}
            </DropdownMenuLinkItem>
          )}
        </TableRowActions>
      );
    }),
  ];

  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">{title}</h3>
          <Badge variant="secondary">{selectedEntries.length}</Badge>
          {!isIntegration && <SkillsAtStartTotal entries={selectedEntries} weightOf={weightOf} />}
        </div>
        <PageActionsMenu
          actions={[
            {
              id: "add",
              label: t("common:btn.add"),
              icon: Plus,
              onSelect: () => setPicking(true),
              disabled: !canReadCatalog,
            },
            {
              id: "import",
              label: t("common:nav.import"),
              icon: Upload,
              ...deedEntry(importDeed),
            },
          ]}
        />
      </div>

      {!canReadCatalog && !error && selectedEntries.length > 0 && (
        <p className="text-muted-foreground text-xs">{catalogUnreadable}</p>
      )}
      {platformLacksLog && !isLoading && !error && (
        <p className="text-warning flex items-start gap-1.5 text-xs" data-testid="platform-no-log">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          {t("editor.platformNoLog")}
        </p>
      )}
      <DataTable
        tableId={isIntegration ? "agent-integrations" : "agent-skills"}
        label={title}
        columns={columns}
        rows={selectedEntries}
        rowKey={(entry) => entry.id}
        isLoading={isLoading}
        failure={error}
        empty={
          <EmptyState
            message={canReadCatalog ? emptyLabel : catalogUnreadable}
            icon={SearchX}
            compact
          >
            {canReadCatalog && (
              <EmptyStateAction
                action={{ label: t("common:btn.add"), onSelect: () => setPicking(true) }}
              />
            )}
          </EmptyState>
        }
      />

      {importSpaces && (
        <ImportModal
          spaces={importSpaces}
          type={type}
          onClose={() => setImportSpaces(null)}
          onImported={addImported}
        />
      )}
      {picking && (
        <ResourcePicker
          title={t("editor.resourceAddTitle", { kind: title })}
          items={(items ?? []).filter((item) => !selectedEntries.some((e) => e.id === item.id))}
          onClose={() => setPicking(false)}
          onAdd={(ids) => {
            add(ids);
            setPicking(false);
          }}
        />
      )}

      {toolsEntry && (
        <ToolsModal
          name={byId.get(toolsEntry.id)?.name || toolsEntry.id}
          entry={toolsEntry}
          spaceId={toolsSpaceId}
          homeSpaceId={homeSpaceId}
          onClose={() => setToolsId(null)}
          onApply={(next) => {
            replaceEntry(toolsEntry.id, next);
            setToolsId(null);
          }}
        />
      )}
    </section>
  );
}

/** What the skills loaded at start take together; nothing when there is none. */
function SkillsAtStartTotal({
  entries,
  weightOf,
}: {
  entries: readonly ResourceEntry[];
  weightOf: (id: string) => SkillWeight;
}) {
  const { t, i18n } = useTranslation("agents");
  const weights = entries.filter((entry) => !entry.on_demand).map((entry) => weightOf(entry.id));
  if (weights.length === 0) return null;
  if (weights.includes("loading")) return <Skeleton className="h-4 w-40" />;
  const known = weights.filter((weight) => typeof weight === "number");
  const tokens = formatCompactTokens(
    known.reduce((sum, weight) => sum + weight, 0),
    i18n.language,
  );
  const unknown = weights.length - known.length;
  return (
    <span className="text-muted-foreground text-xs">
      {known.length === 0
        ? t("editor.skillsAtStartUnknown")
        : unknown === 0
          ? t("editor.skillsAtStart", { tokens })
          : t("editor.skillsAtStartPartial", { tokens, count: unknown })}
    </span>
  );
}

/** An integration's allowed tools, edited on a copy and applied to the draft. */
function ToolsModal({
  name,
  spaceId,
  homeSpaceId,
  entry,
  onClose,
  onApply,
}: {
  name: string;
  spaceId?: string;
  homeSpaceId: string | null;
  entry: ResourceEntry;
  onClose: () => void;
  onApply: (entry: ResourceEntry) => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const [draft, setDraft] = useState(entry);
  const manifest = useIntegrationDetail(entry.id, spaceId).data?.manifest;
  // A limit on an unselected `api_call` stays in the draft, to come back with it, and is not applied.
  const applied = manifest ? withoutUnusedApiAccess(draft, manifest) : draft;
  return (
    <FormModal
      title={t("editor.toolsTitle", { name })}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        onApply(applied);
      }}
      submitLabel={t("editor.apply")}
      submitDisabled={apiAccessProblem(applied.api_access) !== null}
      className="sm:max-w-2xl"
    >
      <div className="max-h-[60dvh] overflow-y-auto">
        <IntegrationToolPicker
          spaceId={spaceId}
          homeSpaceId={homeSpaceId}
          packageId={entry.id}
          entry={draft}
          onChange={setDraft}
        />
      </div>
    </FormModal>
  );
}

/** The catalogue of what can be added, searched and ticked, in a modal. */
export function ResourcePicker({
  title,
  items,
  isLoading = false,
  error,
  noMatch,
  onClose,
  onAdd,
}: {
  title: string;
  items: CatalogItem[];
  /** For a caller that reads the catalogue once the picker is open. */
  isLoading?: boolean;
  /** Why the catalogue could not be read. */
  error?: unknown;
  /** Said when nothing answers the search; the dependencies' by default. */
  noMatch?: string;
  onClose: () => void;
  onAdd: (ids: string[]) => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const list = useLocalListParams();
  const [picked, setPicked] = useState<string[]>([]);
  const shown = items.filter((item) =>
    matchesSearch(list.search, [item.id, item.name, item.description]),
  );

  return (
    <Modal
      onClose={onClose}
      title={title}
      className="sm:max-w-2xl"
      actions={
        <Button type="button" disabled={picked.length === 0} onClick={() => onAdd(picked)}>
          {t("editor.resourceAddSelection", { count: picked.length })}
        </Button>
      }
    >
      <ListToolbar
        search={{
          value: list.search,
          onChange: list.setSearch,
          placeholder: t("editor.resourceSearch"),
        }}
      />
      <div className="border-border max-h-[50dvh] divide-y overflow-y-auto rounded-lg border">
        {isLoading ? (
          <Waiting className="flex flex-col gap-4 p-4">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-5 w-2/3" />
            ))}
          </Waiting>
        ) : error ? (
          <ErrorState error={error} compact />
        ) : shown.length === 0 ? (
          <NoMatchState message={noMatch ?? t("editor.resourceNoMatch")} onReset={list.reset} />
        ) : (
          shown.map((item) => (
            <label
              key={item.id}
              className="hover:bg-muted/50 flex cursor-pointer items-center gap-3 px-4 py-3"
            >
              <Checkbox
                checked={picked.includes(item.id)}
                onCheckedChange={() =>
                  setPicked((prev) =>
                    prev.includes(item.id)
                      ? prev.filter((id) => id !== item.id)
                      : [...prev, item.id],
                  )
                }
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                  {item.name || item.id}
                  {item.source === "system" && (
                    <ShieldCheck className="text-muted-foreground size-3.5 shrink-0" />
                  )}
                </span>
                {item.description && (
                  <span className="text-muted-foreground truncate text-xs">{item.description}</span>
                )}
              </span>
            </label>
          ))
        )}
      </div>
    </Modal>
  );
}
