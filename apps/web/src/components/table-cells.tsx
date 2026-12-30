// SPDX-License-Identifier: Apache-2.0

/**
 * The cells every `DataTable` column set draws, so a muted line, a date, a
 * dash or a list of names looks the same in every table. A cell with a
 * `title` is raised above the row's link (`relative z-10`, see `data-table.tsx`):
 * otherwise the row swallows the hover that shows it.
 */

import type { ReactNode } from "react";
import { Link, type LinkProps } from "react-router";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { formatDateField } from "../lib/format-date";
import { SkeletonLine } from "./skeleton-line";

/** One truncated line: muted `text-xs` by default, the row's name when `strong`. */
export function CellText({
  children,
  title,
  strong = false,
  mono = false,
  className,
}: {
  children: ReactNode;
  /** Full text on hover. */
  title?: string;
  strong?: boolean;
  mono?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "block truncate",
        strong ? "text-foreground text-sm font-medium" : "text-muted-foreground text-xs",
        mono && "font-mono",
        title && "relative z-10",
        className,
      )}
      title={title}
    >
      {children}
    </span>
  );
}

/** A row's link, for a cell that draws it (`DataColumn.drawsLink`). */
export type RowLink = Pick<LinkProps, "to" | "state" | "onClick" | "aria-label">;

/** Both lines of {@link CellIdentity}, on the tracks its `aside` stands on too. */
const IDENTITY_LINES = "col-[1/3] row-[1/3] grid min-w-0 grid-cols-subgrid grid-rows-subgrid";

/**
 * A row's first cell: its media (an icon tile, a logo, a thumbnail — the caller's, at its own
 * size), its name with `marks` after it, then ONE muted line saying what the object is: the
 * `detail` pieces joined with « · », then each of `detailNodes` after a « · » of its own. Its
 * loading twin is `<CellPlaceholder icon={the media's size and radius} twoLines />`.
 *
 * The `link` holds the two lines alone and covers the whole cell, `media` included. `aside` ends the
 * name's line outside it: a link of its own.
 */
export function CellIdentity({
  media,
  name,
  nameTitle,
  marks,
  detail,
  mono = false,
  detailNodes,
  aside,
  link,
}: {
  media?: ReactNode;
  name: ReactNode;
  /** Full name on hover; `name` itself when it is text. */
  nameTitle?: string;
  /** Inline marks after the name, on its line (a badge, a count). */
  marks?: ReactNode;
  /** The sub-line's text pieces; empty ones are skipped, and none at all draws the dash. */
  detail: readonly (string | null | undefined | false)[];
  /** The text is an identifier. */
  mono?: boolean;
  /** Elements after the text (the row's space). One that renders nothing takes its « · » with it. */
  detailNodes?: readonly ReactNode[];
  aside?: ReactNode;
  link?: RowLink;
}) {
  const text = detail.filter(Boolean).join(" · ");
  const lines = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <CellText strong title={nameTitle ?? (typeof name === "string" ? name : undefined)}>
          {name}
        </CellText>
        {marks}
      </span>
      <span className="text-muted-foreground col-span-2 flex min-w-0 items-center gap-1 text-xs">
        <CellText mono={mono} title={text || undefined}>
          {text || <CellEmpty />}
        </CellText>
        {detailNodes?.map((node, i) => (
          <span
            // Positional: the caller's pieces in a fixed order. Whole up to half the line, so
            // a long text ellipsizes before it instead of both shrinking by their widths (a
            // short text clipped beside a long space name, a space name crushed to its tile).
            key={i}
            className="flex max-w-1/2 min-w-0 shrink-0 items-center gap-1 before:content-['·'] empty:hidden"
          >
            {node}
          </span>
        ))}
      </span>
    </>
  );
  return (
    // `flex-1` at both levels: the sub-line spans the whole cell (the table wraps an identity cell
    // in a flex row of its own), so a trailing node's half-line cap reads the cell, not the text.
    <div className="relative flex min-w-0 flex-1 items-center gap-3">
      {media}
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,max-content)_1fr]">
        {link ? (
          <Link
            {...link}
            className={cn(
              IDENTITY_LINES,
              "focus-visible:outline-ring rounded-sm after:absolute after:inset-0 focus-visible:outline-2",
            )}
          >
            {lines}
          </Link>
        ) : (
          <div className={IDENTITY_LINES}>{lines}</div>
        )}
        <div className="relative z-10 col-start-2 row-start-1 ml-1.5 flex items-center justify-self-start empty:hidden">
          {aside}
        </div>
      </div>
    </div>
  );
}

/** The one way a cell says "nothing here". */
export function CellEmpty() {
  return <span className="text-muted-foreground/50">—</span>;
}

/** A date, or the dash. Its column carries `align: "end"`. */
export function CellDate({
  value,
  granularity = "datetime",
}: {
  value: string | Date | number | null | undefined;
  granularity?: "date" | "datetime";
}) {
  if (value === null || value === undefined) return <CellEmpty />;
  return <CellText>{formatDateField(value, granularity)}</CellText>;
}

/**
 * A cell while its rows load (`DataColumn.placeholder`): an optional icon tile
 * (`icon` carries the real tile's size and radius), then `CellText`'s lines — the
 * row's name over a muted line with `twoLines`, else one muted line.
 */
export function CellPlaceholder({ icon, twoLines = false }: { icon?: string; twoLines?: boolean }) {
  const lines = twoLines ? (
    <div className="flex min-w-0 flex-1 flex-col">
      <SkeletonLine className="w-32 max-w-full text-sm font-medium" />
      <SkeletonLine className="w-48 max-w-full text-xs" />
    </div>
  ) : (
    <SkeletonLine className="w-3/4 max-w-full text-xs" />
  );
  if (!icon) return lines;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <Skeleton className={cn("shrink-0", icon)} />
      {lines}
    </div>
  );
}
