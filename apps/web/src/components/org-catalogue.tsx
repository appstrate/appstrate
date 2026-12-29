// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue page's body: what the organization's spaces could be given and what they already
 * have, each package's placement per space being the library's (`cataloguePlacement`).
 *
 * A row opens the package's sheet (`/o/<org>/packages/…`), not a Studio page: a Studio address is
 * in one space, and the catalogue is the organization's. It stands in no space: a package's one
 * deed is « Gérer l'accès… », which decides every space at once, and the table's bulk activation
 * installs into the space the click chooses (a separate step when several fit), the request
 * naming it.
 */
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { useSpaceStep } from "../hooks/use-space-step";
import { catalogueInstallPlan, catalogueSpaces } from "../lib/catalogue-space";
import { CatalogueBulkActivate } from "./catalogue-bulk-activate";
import { useCatalogueDeeds } from "../hooks/use-catalogue-deeds";
import { useActivationClosure } from "./use-activation-closure";
import { catalogueListAddress, type CatalogueView } from "../lib/catalogue-link";
import { useOrg } from "../hooks/use-org";
import { usePackageOwnerOf, useSpaces } from "../hooks/use-spaces";
import { useAgents } from "../hooks/use-packages";
import { PackageIcon } from "./package-icon";
import { PACKAGE_TYPE_ICON } from "../lib/package-type-icon";
import { catalogueRows, useCatalogueLibrary, type LibraryPackageItem } from "../hooks/use-library";
import { catalogueAdd, catalogueRowOpens } from "../lib/catalogue-gates";
import {
  cataloguePlacement,
  placementIn,
  type CataloguePlacement,
  type PlacementState,
} from "../lib/catalogue-placement";
import { useListParams } from "../lib/list-params";
import { INTEGRATION_SOURCES } from "../lib/integration-collection";
import { IntegrationSourceLabel } from "./integration-source-label";
import { CollectionTabs } from "./detail-tabs";
import type { CardItem } from "../lib/package-card-item";
import { PackageCardSkeleton } from "./package-card";
import { CatalogueCardAccess } from "./catalogue-card-access";
import { PackageCollection } from "./package-collection";
import { usePackageNameColumn } from "./package-columns";
import { useColumnVisibility } from "../stores/column-visibility-store";
import type { FilterSpec } from "./list-toolbar";
import {
  useCatalogueActionsColumn,
  useCatalogueSourceColumn,
  useCatalogueOriginColumn,
  useCatalogueSpaceColumns,
  useCatalogueSelectColumn,
} from "./catalogue-columns";
import { SettingsHeading } from "./settings/settings-heading";
import { teamSpacePredicate } from "../lib/org-offer-change";
import { CATALOGUE_KIND_TITLE_KEY } from "../lib/settings-surface";
import { useSheetPath } from "../hooks/use-scope";

const toCardItem = (pkg: LibraryPackageItem): CardItem => ({
  id: pkg.id,
  displayName: pkg.name || pkg.id,
  description: pkg.description,
  type: pkg.type,
  source: pkg.source as CardItem["source"],
  replacedBy: pkg.replaced_by,
});

export function OrgCatalogue({
  org,
  view,
  type: active,
}: {
  /** The organization's slug, from the address. */
  org: string;
  /** Both from the URL, so a link opens exactly one view. */
  view: CatalogueView;
  type: PackageType;
}) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const installStep = useSpaceStep();
  const { currentOrg } = useOrg();
  const { data: library, isLoading, error } = useCatalogueLibrary();
  const closure = useActivationClosure();
  const list = useListParams(["state", "origin", "source"]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // A tick belongs to one list: another view or kind starts with none.
  const listKey = `${view}/${active}`;
  const [selectedIn, setSelectedIn] = useState(listKey);
  if (selectedIn !== listKey) {
    setSelectedIn(listKey);
    setSelected(new Set());
  }

  const discovering = view === "discover";
  const layout: "cards" | "table" = discovering ? "cards" : "table";
  const titleKey = CATALOGUE_KIND_TITLE_KEY[active];
  const orgName = currentOrg?.name ?? "";

  // An integration's logo and source ride on its library row, for every package listed (one
  // active nowhere included). An agent's identity (icon and colour) is the agent index's, read in
  // every space reached.
  const { data: agentsHere, isLoading: agentsHerePending } = useAgents({
    spanning: true,
    enabled: active === "agent",
  });
  const agentLook = new Map((agentsHere ?? []).map((agent) => [agent.id, agent] as const));
  // One tile per package; an agent's waits for the read that carries it.
  const tileOf = (item: LibraryPackageItem, name: string) =>
    active === "agent" && agentsHerePending ? (
      <Skeleton className="size-10 rounded-[10px]" />
    ) : (
      <PackageIcon
        type={active}
        id={item.id}
        name={name}
        icon={active === "agent" ? agentLook.get(item.id)?.icon : item.icon}
        color={agentLook.get(item.id)?.color}
      />
    );
  const spaces = library?.spaces ?? [];
  const { data: reachable } = useSpaces();
  const installSpaces = catalogueSpaces(reachable, active);
  const isTeamSpace = teamSpacePredicate(reachable);
  const teamSpaces = spaces.filter((space) => isTeamSpace(space.id));
  const sheet = useSheetPath();
  const navigate = useNavigate();
  const location = useLocation();

  const ofKind: LibraryPackageItem[] = catalogueRows(library, active) ?? [];
  const placementById = new Map(
    ofKind.map((item) => [item.id, cataloguePlacement(item, null)] as const),
  );
  const sources = list.values("source", INTEGRATION_SOURCES);
  const all = ofKind.filter((item) => {
    if (active === "integration" && sources.length > 0) {
      if (!item.source_kind || !sources.includes(item.source_kind)) return false;
    }
    // Découvrir is the WHOLE catalogue, not the complement of the placed half: otherwise
    // agents and skills (placed by their home) would empty it.
    if (discovering) return true;
    const placement = placementById.get(item.id);
    return !!placement && !placement.unplaced;
  });
  const rowOf = (item: Pick<CardItem, "id">) => ofKind.find((row) => row.id === item.id);
  /**
   * The bulk activation switches a row on in `target` only where it is not running there and
   * `catalogueAdd` says « activate »: a package whose activation asks « Accès » is decided there.
   */
  const canActivateIn = (item: Pick<CardItem, "id">, target: string) => {
    const row = rowOf(item);
    const placement = placementById.get(item.id);
    if (!row || !placement || placementIn(placement, target) === "active") return false;
    return catalogueAdd(row, target) === "activate";
  };
  /** A row may be ticked when some space the reader may install into would switch it on. */
  const canActivate = (item: CardItem) =>
    installSpaces.some((space) => canActivateIn(item, space.id));
  const deedsOfRow = useCatalogueDeeds();

  const deedsOf = (item: Pick<CardItem, "id">) => {
    const row = rowOf(item);
    return row ? deedsOfRow(row) : undefined;
  };
  // « Accès » is the sheet's tab: every door to it leads there.
  const openAccess = (item: Pick<CardItem, "id">) => navigate(sheet(item.id, { tab: "access" }));

  // The map's only; `catalogueListAddress` drops the key when the view changes.
  const states: PlacementState[] = discovering
    ? []
    : list.values("state", ["active", "inactive"] as const);
  const inTeams = (ids: string[]) => ids.some(isTeamSpace);
  const statesIn = (placement: CataloguePlacement): PlacementState[] => {
    const out: PlacementState[] = [];
    if (inTeams(placement.activeIn)) out.push("active");
    if (inTeams(placement.inactiveIn)) out.push("inactive");
    return out;
  };
  const rows = all.filter((item) => {
    const placement = placementById.get(item.id);
    if (!placement) return false;
    if (states.length === 0) return true;
    return statesIn(placement).some((state) => states.includes(state));
  });
  const stateFilter: FilterSpec = {
    id: "state",
    label: t("providers.col.state"),
    values: states,
    options: [
      { value: "active", label: t("catalogue.filter.active") },
      { value: "inactive", label: t("catalogue.filter.inactive") },
    ],
    onChange: list.setValues("state"),
  };
  const sourceFilter: FilterSpec = {
    id: "source",
    label: t("integrations.col.source"),
    values: sources,
    options: INTEGRATION_SOURCES.map((source) => ({
      value: source,
      label: t(`integrations.source.${source}`),
    })),
    onChange: list.setValues("source"),
  };
  const offered: CardItem[] = rows.map((item) => {
    const look = agentLook.get(item.id);
    const row: CardItem = {
      ...toCardItem(item),
      ...(active === "agent" && { identity: { icon: look?.icon, color: look?.color } }),
      ...(active === "integration" && { logo: item.icon ?? undefined }),
    };
    if (layout !== "cards") return row;
    const placement = placementById.get(item.id);
    const icon = tileOf(item, row.displayName);
    const sourceKind = item.source_kind ?? undefined;
    const runsSomewhere = !!placement && placement.activeIn.length > 0;
    const canOpenAudience = deedsOfRow(item).audience;
    return {
      ...row,
      icon,
      // In the footer row, at the card's end as « … » at the table row's: beside the title it
      // would take the name's width.
      actions:
        runsSomewhere || canOpenAudience ? (
          <div className="ml-auto flex min-w-0 justify-end">
            <CatalogueCardAccess
              active={runsSomewhere}
              onOpenAudience={canOpenAudience ? () => openAccess(item) : undefined}
            />
          </div>
        ) : undefined,
      meta: (
        <>
          <span className="truncate">
            {item.source === "system" ? t("catalogue.sourceSystem") : orgName}
          </span>
          {sourceKind && (
            <>
              <span aria-hidden>·</span>
              <IntegrationSourceLabel source={sourceKind} />
            </>
          )}
        </>
      ),
    };
  });

  const activatable = offered.filter(canActivate).map((item) => item.id);
  const allSelected = activatable.length > 0 && activatable.every((id) => selected.has(id));
  const picked = offered.filter((item) => selected.has(item.id));
  // The spaces where part of the selection switches on, each with the rows it would receive.
  const installPlan = catalogueInstallPlan(installSpaces, picked, canActivateIn);
  const installable = picked.filter((item) =>
    installPlan.some((entry) => entry.rows.includes(item)),
  );
  const openSheet = (item: Pick<CardItem, "id">) => navigate(sheet(item.id));

  const { columns: nameColumns, menu: columnMenu } = useColumnVisibility(`catalogue-${active}`, [
    usePackageNameColumn(),
  ]);
  const selectColumn = useCatalogueSelectColumn({
    selected,
    allSelected,
    selectable: canActivate,
    onToggle: (id) => {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setSelected(next);
    },
    onToggleAll: () => setSelected(allSelected ? new Set() : new Set(activatable)),
  });
  const ownerOf = usePackageOwnerOf();
  // `null` when the caller does not reach the home: the server withholds the id (RBAC spec §6.9).
  const originColumn = useCatalogueOriginColumn(
    orgName,
    (item) => ownerOf(placementById.get(item.id)?.homeSpaceId) ?? null,
  );
  /** The ticked rows that switch on in `spaceId`, each asked its closure. */
  const activateIn = (spaceId: string) => {
    for (const item of installPlan.find((entry) => entry.space.id === spaceId)?.rows ?? [])
      void closure.activateIn({ ...item, name: item.displayName }, spaceId);
    setSelected(new Set());
  };
  /** One space receives the selection: there. Several: the reader chooses at the click. */
  const activatePicked = () => {
    const [only] = installPlan;
    if (installPlan.length === 1 && only) return activateIn(only.space.id);
    installStep.ask({
      spaces: installPlan.map((entry) => entry.space),
      title: t("installStep.title"),
      confirm: t("installStep.confirm"),
      hints: Object.fromEntries(
        installPlan.map((entry) => [
          entry.space.id,
          t("installStep.hint", { count: entry.rows.length, total: installable.length }),
        ]),
      ),
      onPick: activateIn,
    });
  };

  const spaceColumns = useCatalogueSpaceColumns({
    spaces: teamSpaces,
    placementOf: (item) => placementById.get(item.id),
  });
  const sourceColumn = useCatalogueSourceColumn((item) => rowOf(item)?.source_kind ?? undefined);
  const actionsColumn = useCatalogueActionsColumn({
    isPending: closure.pending,
    deedsOf,
    onOpen: openSheet,
    onAccess: openAccess,
  });

  // The two views are one set seen two ways: they sit in the bar; the rail keeps the kinds.
  const viewSwitcher = (
    <CollectionTabs
      value={view}
      label={t("catalogue.viewLabel")}
      hrefOf={(id) => catalogueListAddress(org, active, id, location.search)}
      options={[
        { value: "discover" as const, label: t("catalogue.viewDiscover") },
        { value: "spaces" as const, label: t("catalogue.viewSpaces") },
      ]}
    />
  );
  return (
    <>
      <PackageCollection
        columnMenu={columnMenu}
        items={offered}
        // An agent's tile waits on its own read (`tileOf`): the rows never do.
        isLoading={isLoading}
        error={error instanceof Error ? error : null}
        holds={active}
        tableId={`catalogue-${active}`}
        entity={t(titleKey)}
        emptyMessage={t(discovering ? "catalogue.emptyDiscover" : "catalogue.emptyPlaced")}
        emptyHint={t(discovering ? "catalogue.emptyDiscoverHint" : "catalogue.emptyPlacedHint")}
        emptyIcon={PACKAGE_TYPE_ICON[active]}
        list={list}
        view={layout}
        header={<SettingsHeading className="mb-4" title={t(titleKey)} />}
        // The library says where a package is placed, not what uses it: an activity filter would
        // match nothing.
        activityFilter={false}
        originLabels={{
          title: t("catalogue.origin"),
          local: t("catalogue.sourceOrg", { name: orgName }),
          system: t("catalogue.sourceSystem"),
        }}
        extraFilters={[
          ...(discovering ? [] : [stateFilter]),
          ...(active === "integration" ? [sourceFilter] : []),
        ]}
        // The catalogue names no space to run in: a run starts from the sheet's « Lancer dans… ».
        cardRun={false}
        cardPlaceholder={<PackageCardSkeleton meta action />}
        columns={[
          // No row any space of the reader's would switch on: no tick, no « tout cocher ».
          ...(activatable.length > 0 ? [selectColumn] : []),
          ...nameColumns,
          originColumn,
          ...(active === "integration" ? [sourceColumn] : []),
          ...spaceColumns,
          actionsColumn,
        ]}
        // A row leads to its sheet (a link: a new tab, a copied address); on the spaces map the
        // access holder's row leads to its « Accès » tab.
        rowHref={(item) =>
          sheet(item.id, {
            tab:
              catalogueRowOpens(layout, !!deedsOf(item)?.audience) === "access"
                ? "access"
                : undefined,
          })
        }
        actions={
          <>
            {viewSwitcher}
            {layout === "table" && picked.length > 0 ? (
              <CatalogueBulkActivate
                count={installable.length}
                pending={closure.pending}
                onActivate={activatePicked}
              />
            ) : null}
          </>
        }
      />
      {closure.dialog}
      {installStep.node}
    </>
  );
}
