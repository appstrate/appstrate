// SPDX-License-Identifier: Apache-2.0

import type { ReactNode, Ref } from "react";
import { useTranslation } from "react-i18next";
import { IdentityTile } from "@appstrate/ui/components/identity-tile";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useViewer } from "../hooks/use-viewer";
import { useSpaces, useSpacesOf } from "../hooks/use-spaces";
import { useCurrentSpaceId } from "../hooks/use-scope";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { PageHeading } from "./page-header";
import { spaceTile } from "../lib/identity-tile-props";
import { spaceLabel, spaceLabels } from "../lib/space-label";
import { STACK_TILE, TileStack } from "@appstrate/ui/components/tile-stack";
import { LabelledTileStack, NamedTileStack } from "@appstrate/ui/components/named-tile-stack";

/** What naming a space reads of it. */
export type SpaceListed = Parameters<typeof spaceTile>[0];

/** The tile and text of each size: `sm` in a list's cell or a card's line, `md` in a picker row, `lg` heading a table row. */
const SIZES = {
  sm: { box: "gap-1.5 text-xs", tile: STACK_TILE },
  md: { box: "gap-2.5 text-sm", tile: "size-6" },
  lg: { box: "gap-3 text-sm", tile: "size-7 rounded-md" },
} as const;

/** A space's tile at one of the {@link SIZES}: the one tile every space listing draws. */
export function SpaceTile({
  space,
  size = "sm",
  className,
}: {
  space: SpaceListed;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const viewer = useViewer();
  return (
    <IdentityTile
      {...spaceTile(space, viewer)}
      className={cn("shrink-0", SIZES[size].tile, className)}
    />
  );
}

/**
 * Several spaces' tiles stacked ({@link TileStack}): the first in front and each next one behind
 * it. Past three, the rest is counted.
 */
export function SpaceTileStack({ spaces }: { spaces: readonly (SpaceListed & { id: string })[] }) {
  return (
    <TileStack
      items={spaces}
      keyOf={(space) => space.id}
      render={(space, className) => <SpaceTile space={space} className={className} />}
      tileClass={STACK_TILE}
      max={3}
      testId="space-tile-stack"
    />
  );
}

/**
 * A space as the app names it everywhere: its tile, then its name in the reader's words
 * (`spaceLabel`: « Mon espace » for the reader's own), truncated with the full name in `title`
 * unless the caller says something else there (why a closed space cannot be entered). The name is
 * raised over a table row's link (`relative z-10`, see `data-table.tsx`), or the row would swallow
 * its hover. `children` follow the name (a marker such as the default space's star).
 */
export function SpaceName({
  space,
  size = "sm",
  title,
  className,
  labelClassName,
  children,
}: {
  space: SpaceListed;
  size?: keyof typeof SIZES;
  title?: string;
  className?: string;
  /** The name's own: where the line may leave the tile alone. */
  labelClassName?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const label = spaceLabel(space, t);
  return (
    <span className={cn("flex min-w-0 items-center", SIZES[size].box, className)}>
      <SpaceTile space={space} size={size} />
      <span className={cn("relative z-10 truncate", labelClassName)} title={title ?? label}>
        {label}
      </span>
      {children}
    </span>
  );
}

/**
 * {@link SpaceName} of a space named by id, read from the space listing; `fallback` (nothing by
 * default) while it is unknown.
 */
export function SpaceNameOf({
  spaceId,
  fallback = null,
  ...props
}: {
  spaceId: string | null | undefined;
  fallback?: ReactNode;
} & Omit<Parameters<typeof SpaceName>[0], "space">) {
  const { data: spaces } = useSpaces();
  const space = spaces?.find((s) => s.id === spaceId);
  return space ? <SpaceName space={space} {...props} /> : fallback;
}

/**
 * Every space a row touched, as every list names several things ({@link NamedTileStack}): the
 * tiles, the first one's name, the others counted « +N » with their names in a tooltip; one space
 * reads as {@link SpaceName}. With `tilesOnly`, for a line with no room for a name, the tiles alone
 * ({@link LabelledTileStack}), every name in the tooltip. `interactive` false inside a link, a
 * button or a menu row: the names in `title` and for a screen reader instead.
 */
export function SpaceTilesOf({
  spaceIds,
  className,
  tilesOnly = false,
  interactive = true,
}: {
  spaceIds: readonly string[];
  className?: string;
  /** The tiles alone, then « +N »: for a line with no room for the names. */
  tilesOnly?: boolean;
  interactive?: boolean;
}) {
  const { t } = useTranslation();
  const spaces = useSpacesOf(spaceIds);
  if (spaces.length === 0) return null;
  const tile = {
    keyOf: (space: (typeof spaces)[number]) => space.id,
    render: (space: (typeof spaces)[number], tileClass: string) => (
      <SpaceTile space={space} className={tileClass} />
    ),
    tileClass: STACK_TILE,
    interactive,
  };
  if (tilesOnly)
    return (
      <LabelledTileStack
        items={spaces}
        {...tile}
        label={spaceLabels(spaces, t)}
        className={className}
        testId="space-tile-stack"
      />
    );
  const [lead, ...others] = spaces;
  if (others.length === 0) return <SpaceName space={lead!} className={className} />;
  const leadName = spaceLabel(lead!, t);
  return (
    <NamedTileStack
      items={spaces}
      {...tile}
      name={leadName}
      nameTitle={leadName}
      others={others.length}
      othersLabel={spaceLabels(others, t)}
      className={cn("text-xs", className)}
      testId="space-tiles"
      tilesTestId="space-tile-stack"
    />
  );
}

/**
 * The working space, named while « Tous les espaces » is on: the screen showing it (a detail page,
 * a dialog an action opened) acts there, which the switcher, on « Tous les espaces », does not say. Nothing in
 * one space, where the switcher names it.
 */
export function WorkingSpaceName({
  spaceId,
  ...props
}: Omit<Parameters<typeof SpaceNameOf>[0], "spaceId"> & { spaceId?: string }) {
  const spanning = useSpansSpaces();
  const workingSpaceId = useCurrentSpaceId();
  return spanning ? <SpaceNameOf spaceId={spaceId ?? workingSpaceId} {...props} /> : null;
}

const SPACE_PILL_CLASS = "bg-card h-6 rounded-md border pr-2 pl-1 font-medium";

/**
 * A space's settings' title, « Réglages de l'espace », the open space named in a pill beside it.
 * Constant, so drawn as is while the rest of the head waits (`SettingsHeadSkeleton`).
 */
export function SpaceSettingsHeading({ actionsRef }: { actionsRef?: Ref<HTMLDivElement> }) {
  const { t } = useTranslation("settings");
  const spaceId = useCurrentSpaceId();
  return (
    <PageHeading
      variant="collection"
      title={t("workspaceSettings.title")}
      aside={
        <SpaceNameOf
          spaceId={spaceId}
          className={cn(SPACE_PILL_CLASS, "max-w-64")}
          fallback={<Skeleton className={cn(SPACE_PILL_CLASS, "w-28 border-transparent")} />}
        />
      }
      actionsRef={actionsRef}
    />
  );
}
