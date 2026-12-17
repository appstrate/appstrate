// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { cn } from "../cn.ts";
import { TileStack } from "./tile-stack.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.tsx";

/** Tiles drawn: the lead's and at most two others behind it; past them, the rest is counted. */
const MAX_TILES = 3;

/**
 * The lead's box never gets narrower than its tiles: a grid whose name column alone shrinks, to
 * nothing, so the name is cut with an ellipsis. A flex box with `min-w-0` may be squeezed below its
 * tiles, which then spill out of it and are painted over what follows on the line (each tile is
 * its own stacking context, {@link TileStack}).
 */
const LEAD_WITH_TILES = "grid min-w-auto grid-flow-col grid-cols-[auto_minmax(0,max-content)]";
/** The same grid without tiles: the name gives way to nothing and adds nothing to the minimum. */
const LEAD_ALONE = "grid grid-cols-[minmax(0,max-content)]";

/**
 * Several things named on one line, the way every list names them (spaces, integrations,
 * people): the tiles stacked ({@link TileStack}, the lead in front), the lead's name, then the
 * others counted as « +N ». `othersLabel` says who the count stands for: in a tooltip, or, with
 * `interactive` false (inside a button, which cannot hold a focusable trigger), in `title` and
 * for a screen reader. The name and the count are raised over a card's or a row's stretched link
 * (`relative z-10`), or it would swallow their hover. No `min-w-0` on the box: it keeps the lead's
 * tiles and the count as its minimum, so a squeezed line cuts the lead's name and never pushes a
 * tile or the count out of it.
 */
export function NamedTileStack<T>({
  items,
  keyOf,
  render,
  tileClass,
  name,
  nameTitle,
  others,
  othersLabel,
  othersContent,
  interactive = true,
  className,
  testId,
  tilesTestId,
}: {
  /** The things drawn as tiles, the lead first; past three, not drawn. */
  items: readonly T[];
  keyOf: (item: T) => string;
  /** One tile; `className` carries the ring and the overlap, and must reach its outer box. */
  render: (item: T, className: string) => ReactNode;
  tileClass: string;
  /** The lead's name, when there is one to say. */
  name?: ReactNode;
  /** The lead's name in full (or what it is), on hover. */
  nameTitle?: string;
  /** How many others the « +N » counts: none, no count. */
  others: number;
  /** Who the count stands for, in words: its accessible name. */
  othersLabel: string;
  /** The tooltip's body, when it says more than `othersLabel` (a heading, one name a line). */
  othersContent?: ReactNode;
  interactive?: boolean;
  className?: string;
  testId?: string;
  tilesTestId?: string;
}) {
  const tiles = items.slice(0, MAX_TILES);
  return (
    <span className={cn("flex items-center gap-2", className)} data-testid={testId}>
      {(tiles.length > 0 || name != null) && (
        <span className={cn("gap-1.5", tiles.length > 0 ? LEAD_WITH_TILES : LEAD_ALONE)}>
          {tiles.length > 0 && (
            <TileStack
              items={tiles}
              keyOf={keyOf}
              render={render}
              tileClass={tileClass}
              testId={tilesTestId}
            />
          )}
          {name != null && (
            <span className="relative z-10 truncate" title={nameTitle}>
              {name}
            </span>
          )}
        </span>
      )}
      {others > 0 && (
        <Labelled label={othersLabel} content={othersContent} interactive={interactive}>
          {`+${others}`}
        </Labelled>
      )}
    </span>
  );
}

/**
 * Several things as their tiles alone, for a line with no room for a name ({@link TileStack}, three
 * at most then « +N »): every one named by `label`, in a tooltip (`content` when it says more), or,
 * with `interactive` false (inside a link, a button or a menu row, which cannot hold a focusable
 * trigger), in `title` and for a screen reader. Nothing when there is none.
 */
export function LabelledTileStack<T>({
  items,
  keyOf,
  render,
  tileClass,
  label,
  content,
  interactive = true,
  className,
  testId,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  /** One tile; `className` carries the ring and the overlap, and must reach its outer box. */
  render: (item: T, className: string) => ReactNode;
  tileClass: string;
  label: string;
  content?: ReactNode;
  interactive?: boolean;
  className?: string;
  testId?: string;
}) {
  if (items.length === 0) return null;
  return (
    <Labelled
      label={label}
      content={content}
      interactive={interactive}
      className={cn("flex", className)}
    >
      <TileStack
        items={items}
        keyOf={keyOf}
        render={render}
        tileClass={tileClass}
        max={MAX_TILES}
        testId={testId}
      />
    </Labelled>
  );
}

/**
 * `children` named by `label`: a focusable trigger opening a tooltip (`content`, else the label),
 * raised over a card's or a row's stretched link (`relative z-10`) or it would swallow the hover;
 * else `title` and the label for a screen reader, the shown text hidden from it.
 */
function Labelled({
  label,
  content,
  interactive,
  className,
  children,
}: {
  label: string;
  content?: ReactNode;
  interactive: boolean;
  className?: string;
  children: ReactNode;
}) {
  const box = cn("relative z-10 shrink-0 tabular-nums", className);
  if (!interactive)
    return (
      <span className={box} title={label}>
        <span aria-hidden className="contents">
          {children}
        </span>
        <span className="sr-only">{label}</span>
      </span>
    );
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} role="img" aria-label={label} className={box} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{content ?? label}</TooltipContent>
    </Tooltip>
  );
}
