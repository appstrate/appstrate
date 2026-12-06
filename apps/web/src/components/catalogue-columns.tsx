// SPDX-License-Identifier: Apache-2.0

/**
 * The columns the catalogue adds to the package table: the tick, the origin, where it runs (the
 * team spaces, a read-only map) and the row deeds.
 */
import { useTranslation } from "react-i18next";
import { Check } from "lucide-react";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { placementIn, type CataloguePlacement } from "../lib/catalogue-placement";
import type { CatalogueDeeds } from "../lib/catalogue-gates";
import type { DataColumn } from "./data-table";
import { CatalogueRowMenu } from "./catalogue-row";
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

const NO_DEEDS: CatalogueDeeds = { audience: false, revokeHere: false };

/** The row's deeds, behind the table's standard "…" menu. */
export function useCatalogueActionsColumn({
  isPending,
  deedsOf,
  onOpen,
  onShare,
  onRevoke,
}: {
  isPending: boolean;
  /** `undefined` for a row the library does not carry: its menu only opens it. */
  deedsOf: (item: CardItem) => CatalogueDeeds | undefined;
  onOpen: (item: CardItem) => void;
  onShare: (item: CardItem) => void;
  onRevoke: (item: CardItem) => void;
}): DataColumn<CardItem> {
  return rowActionsColumn((item) => (
    <CatalogueRowMenu
      item={item}
      // A row the library does not hold offers no deed.
      deeds={deedsOf(item) ?? NO_DEEDS}
      isPending={isPending}
      onOpen={onOpen}
      onShare={onShare}
      onRevoke={onRevoke}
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
 * The « Par espace » map: how many team spaces run the package (« Toutes » when every one does,
 * those created later included), then one column per team space saying its state there, running,
 * placed and switched off, or absent. A map, not a control: the row opens « Accès », the one place
 * that changes it and knows the offer. A personal space is the reader's own and stays out, as in
 * « Accès ».
 */
export function useCatalogueSpaceColumns({
  spaces,
  currentSpaceId,
  placementOf,
  everyTeamSpaceOf,
}: {
  /** The team spaces the caller reaches. */
  spaces: readonly { id: string; name: string }[];
  currentSpaceId: string | null;
  placementOf: (item: CardItem) => CataloguePlacement | undefined;
  everyTeamSpaceOf: (item: CardItem) => boolean;
}): DataColumn<CardItem>[] {
  const { t } = useTranslation("settings");

  const reach: DataColumn<CardItem> = {
    id: "team-spaces",
    header: t("catalogue.col.teamSpaces"),
    width: 144,
    cell: (item) => {
      if (everyTeamSpaceOf(item)) {
        return (
          <CellText title={t("catalogue.addedAllTeams")}>{t("catalogue.allTeamsShort")}</CellText>
        );
      }
      const placement = placementOf(item);
      const count = spaces.filter((space) => placement?.activeIn.includes(space.id)).length;
      return count > 0 ? <CellText>{count}</CellText> : <CellEmpty />;
    },
  };

  return [
    reach,
    ...spaces.map((space, index): DataColumn<CardItem> => ({
      id: `space:${space.id}`,
      header: space.name,
      // The catalogue spans every space, so the one the app acts in (launches, runs) has to be SAID.
      headerNode:
        space.id === currentSpaceId ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">{space.name}</span>
            <span className="bg-primary/15 text-primary rounded px-1 text-[10px] leading-4 font-medium">
              {t("catalogue.here")}
            </span>
          </span>
        ) : undefined,
      // The pinned first column also carries the "ici" pill.
      width: index === 0 ? 140 : 104,
      elastic: true,
      cell: (item) => {
        const placement = placementOf(item);
        const state = placement ? placementIn(placement, space.id) : null;
        if (state === "active") {
          return (
            <span className="text-success flex items-center">
              <Check className="size-4" aria-hidden />
              <span className="sr-only">{t("catalogue.filter.active")}</span>
            </span>
          );
        }
        // Placed and off: the map is the one place an administrator sees it (no « Retirer » here).
        if (state === "inactive") return <CellText>{t("catalogue.filter.inactive")}</CellText>;
        return <CellEmpty />;
      },
    })),
  ];
}
