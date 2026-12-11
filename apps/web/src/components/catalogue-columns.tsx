// SPDX-License-Identifier: Apache-2.0

// The columns the catalogue adds to the package table: the tick, the origin, the team-space map and the row deeds.
import { useTranslation } from "react-i18next";
import { Check } from "lucide-react";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { placementIn, type CataloguePlacement } from "../lib/catalogue-placement";
import { NO_CATALOGUE_DEEDS, type CatalogueDeeds } from "../lib/catalogue-deeds";
import type { DataColumn } from "./data-table";
import { CatalogueRowMenu, type CatalogueActs } from "./catalogue-row";
import { HereBadge } from "./here-badge";
import { rowActionsColumn } from "./row-actions-column";
import { CellEmpty, CellText } from "./table-cells";
import { MetaBadge } from "./status-badge";
import type { CardItem } from "../lib/package-card-item";
import type { IntegrationSource } from "../lib/integration-collection";
import { IntegrationSourceLabel } from "./integration-source-label";

export function useCatalogueSelectColumn({
  selected,
  allSelected,
  selectable,
  onToggle,
  onToggleAll,
}: {
  selected: ReadonlySet<string>;
  allSelected: boolean;
  /** A row with nothing to activate cannot be part of a bulk activation. */
  selectable: (item: CardItem) => boolean;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
}): DataColumn<CardItem> {
  const { t } = useTranslation("settings");

  return {
    id: "select",
    header: t("catalogue.selectColumn"),
    headerNode: (
      <Checkbox
        checked={allSelected}
        onCheckedChange={onToggleAll}
        aria-label={t("models.form.discoverSelectAll")}
      />
    ),
    width: 36,
    control: true,
    cell: (item) =>
      selectable(item) ? (
        // Raised above the row's link overlay, or ticking would open the package.
        <span className="relative z-10 flex">
          <Checkbox
            checked={selected.has(item.id)}
            onCheckedChange={() => onToggle(item.id)}
            aria-label={t("catalogue.selectOne", { name: item.displayName })}
          />
        </span>
      ) : null,
  };
}

/**
 * The one origin column of every package table: the provider, with the package's owner
 * (« Appartient à l'équipe Studio », its home space, which governs the draft) under it. A column
 * each would cost a whole track. A system package has no owner.
 */
export function useCatalogueOriginColumn<
  T extends { source?: string | null; autoInstalled?: boolean } = CardItem,
>(orgName: string, ownerOf?: (item: T) => string | null): DataColumn<T> {
  const { t } = useTranslation(["settings", "agents"]);
  return {
    id: "origin",
    header: t("catalogue.origin"),
    width: 128,
    cell: (item) => {
      const owner = item.source === "system" ? null : ownerOf?.(item);
      return (
        // `items-start` sizes each child to its content, so a long name would never meet
        // the track's edge and `truncate` would not engage: cap them at the column.
        <span className="flex min-w-0 flex-col items-start [&>*]:max-w-full">
          <CellText>{item.source === "system" ? t("catalogue.sourceSystem") : orgName}</CellText>
          {item.autoInstalled && <MetaBadge label={t("agents:list.badgeAutoInstalled")} />}
          {owner && (
            <span className="text-muted-foreground/70 truncate text-[0.68rem]" title={owner}>
              {owner}
            </span>
          )}
        </span>
      );
    },
  };
}

/** The row's deeds, behind the table's standard "…" menu. */
export function useCatalogueActionsColumn({
  isPending,
  deedsOf,
  onOpen,
  acts,
}: {
  isPending: boolean;
  /** `undefined` for a row the library does not carry: its menu only opens it. */
  deedsOf: (item: CardItem) => CatalogueDeeds | undefined;
  onOpen: (item: CardItem) => void;
  acts: CatalogueActs;
}): DataColumn<CardItem> {
  return rowActionsColumn((item) => (
    <CatalogueRowMenu
      item={item}
      // A row the library does not hold offers no deed.
      deeds={deedsOf(item) ?? NO_CATALOGUE_DEEDS}
      isPending={isPending}
      onOpen={onOpen}
      acts={acts}
    />
  ));
}

/** Where an integration's tools come from (`IntegrationSourceLabel`), one column of the integration tables. */
export function useCatalogueSourceColumn<T = CardItem>(
  sourceOf: (item: T) => IntegrationSource | undefined,
): DataColumn<T> {
  const { t } = useTranslation("settings");
  return {
    id: "source",
    header: t("integrations.col.source"),
    width: 120,
    cell: (item) => {
      const source = sourceOf(item);
      if (!source) return <CellEmpty />;
      return (
        <IntegrationSourceLabel source={source} stacked className="text-muted-foreground text-xs" />
      );
    },
  };
}

/**
 * The « Par espace » map: a check when the package runs in at least one space the reader sees,
 * theirs included, then one column per team space saying its state there. A map, not a control:
 * the row opens « Accès ».
 */
export function useCatalogueSpaceColumns({
  spaces,
  currentSpaceId,
  placementOf,
}: {
  /** The team spaces the caller reaches. */
  spaces: readonly { id: string; name: string }[];
  currentSpaceId: string | null;
  placementOf: (item: CardItem) => CataloguePlacement | undefined;
}): DataColumn<CardItem>[] {
  const { t } = useTranslation("settings");

  const activeCheck = (label: string) => (
    <span className="text-success flex items-center">
      <Check className="size-4" aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
  const anywhere: DataColumn<CardItem> = {
    id: "active",
    header: t("catalogue.filter.active"),
    width: 96,
    cell: (item) =>
      (placementOf(item)?.activeIn.length ?? 0) > 0 ? (
        activeCheck(t("catalogue.activeSomewhere"))
      ) : (
        <CellEmpty />
      ),
  };

  return [
    anywhere,
    ...spaces.map((space, index): DataColumn<CardItem> => ({
      id: `space:${space.id}`,
      header: space.name,
      // The catalogue spans every space, so the one the app acts in (launches, runs) has to be SAID.
      headerNode:
        space.id === currentSpaceId ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">{space.name}</span>
            <HereBadge />
          </span>
        ) : undefined,
      // The pinned first column also carries the "ici" pill.
      width: index === 0 ? 140 : 104,
      elastic: true,
      cell: (item) => {
        const placement = placementOf(item);
        const state = placement ? placementIn(placement, space.id) : null;
        if (state === "active") return activeCheck(t("catalogue.filter.active"));
        // Placed and off: the map is the one place an administrator sees it (no « Retirer » here).
        if (state === "inactive") return <CellText>{t("catalogue.filter.inactive")}</CellText>;
        return <CellEmpty />;
      },
    })),
  ];
}
