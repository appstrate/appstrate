// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { LabelledTileStack, NamedTileStack } from "@appstrate/ui/components/named-tile-stack";
import { STACK_TILE } from "@appstrate/ui/components/tile-stack";
import { useSpaceLabelOf, useSpaces } from "../hooks/use-spaces";
import { spaceLabel } from "../lib/space-label";
import { SpaceTile } from "./space-name";
import type { CardItem } from "../lib/package-card-item";

/** What naming a package's spaces reads of its row or its detail. */
export interface PackageSpacesOf {
  homeSpaceId?: CardItem["homeSpaceId"];
  spaceIds?: readonly string[];
  source?: string;
}

/**
 * The spaces a package is active in (`spaceIds`), in a list spanning spaces or on its page,
 * named as every list names several things ({@link NamedTileStack}): its home's tile with the
 * others' stacked behind, its home's name, then the others as a count. Switched off at home, its
 * first active space leads instead. A system package has no home: its first active space leads
 * the same way, and nothing is drawn when it is active nowhere. A home withheld from the reader is
 * named by a muted label, and the count covers every space. With `tilesOnly` (a card's footer, a
 * page's header),
 * the tiles alone, every space it is active in named in their tooltip.
 */
export function PackageSpaces({
  item,
  tilesOnly = false,
  className,
}: {
  item: PackageSpacesOf;
  tilesOnly?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("common");
  const system = item.source === "system";
  const spaceIds = item.spaceIds ?? [];
  const labelOf = useSpaceLabelOf();
  const { data: spaces } = useSpaces();
  const home = system ? null : (item.homeSpaceId ?? null);
  const homeActive = !!home && spaceIds.includes(home);
  const lead = homeActive ? home : home || system ? (spaceIds[0] ?? null) : null;
  const others = spaceIds.filter((id) => id !== lead);
  const names = others.flatMap((id) => labelOf(id) ?? []);
  const leadSpace = spaces?.find((space) => space.id === lead);
  const shown = [leadSpace, ...others.map((id) => spaces?.find((space) => space.id === id))];
  const tiles = leadSpace ? shown.filter((space) => space !== undefined) : [];
  if (system && spaceIds.length === 0) return null;
  if (tilesOnly) {
    return (
      <LabelledTileStack
        items={spaceIds.flatMap((id) => spaces?.find((space) => space.id === id) ?? [])}
        keyOf={(space) => space.id}
        render={(space, className) => <SpaceTile space={space} className={className} />}
        tileClass={STACK_TILE}
        label={t("packageSpaces.activeIn", {
          names: spaceIds.flatMap((id) => labelOf(id) ?? []).join(", "),
        })}
        testId="space-tile-stack"
      />
    );
  }
  const leadName = leadSpace
    ? spaceLabel(leadSpace, t)
    : home || system
      ? undefined
      : t("packageSpaces.hiddenHome");
  return (
    <NamedTileStack
      items={tiles}
      keyOf={(space) => space.id}
      render={(space, className) => <SpaceTile space={space} className={className} />}
      tileClass={STACK_TILE}
      name={leadName}
      nameTitle={leadName}
      others={names.length}
      othersLabel={t(homeActive ? "packageSpaces.alsoActiveIn" : "packageSpaces.availableIn", {
        names: names.join(", "),
      })}
      className={cn("text-muted-foreground", className)}
      testId="package-spaces"
      tilesTestId="space-tile-stack"
    />
  );
}
