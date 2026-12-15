// SPDX-License-Identifier: Apache-2.0

/**
 * The cells every `DataTable` column set draws, so a muted line, a date, a
 * dash or a list of names looks the same in every table. A cell with a
 * `title` is raised above the row's link (`relative z-10`, see `data-table.tsx`):
 * otherwise the row swallows the hover that shows it.
 */

import type { ReactNode } from "react";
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

/**
 * A row's first cell: its media (an icon tile, a logo, a thumbnail — the caller's, at its own
 * size), its name with `marks` after it, then ONE muted line saying what the object is: the
 * `detail` pieces joined with « · », then each of `detailNodes` after a « · » of its own. Its
 * loading twin is `<CellPlaceholder icon={the media's size and radius} twoLines />`.
 */
export function CellIdentity({
  media,
  name,
  nameTitle,
  marks,
  detail,
  detailTitle,
  mono = false,
  detailNodes,
}: {
  media?: ReactNode;
  name: ReactNode;
  /** Full name on hover; `name` itself when it is text. */
  nameTitle?: string;
  /** Inline marks after the name, on its line (a badge, a count). */
  marks?: ReactNode;
  /** The sub-line's text pieces; empty ones are skipped, and none at all draws the dash. */
  detail: readonly (string | null | undefined | false)[];
  /** Full sub-line on hover; the joined text by default. */
  detailTitle?: string;
  /** The text is an identifier. */
  mono?: boolean;
  /** Elements after the text (the row's space). One that renders nothing takes its « · » with it. */
  detailNodes?: readonly ReactNode[];
}) {
  const text = detail.filter(Boolean).join(" · ");
  return (
    // `flex-1` at both levels: the sub-line spans the whole cell (the table wraps an identity cell
    // in a flex row of its own), so a trailing node's half-line cap reads the cell, not the text.
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {media}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <CellText strong title={nameTitle ?? (typeof name === "string" ? name : undefined)}>
            {name}
          </CellText>
          {marks}
        </span>
        <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
          <CellText mono={mono} title={detailTitle ?? (text || undefined)}>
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

/** Names joined on one line, the whole list on hover; the dash when there is none. */
export function CellList({ items }: { items: readonly string[] }) {
  if (items.length === 0) return <CellEmpty />;
  const text = items.join(", ");
  return <CellText title={text}>{text}</CellText>;
}

/**
 * A cell while its rows load (`DataColumn.placeholder`): an optional icon tile
 * (`icon` carries the real tile's size and radius), then `CellText`'s lines — the
 * row's name over a muted line with `twoLines`, else one muted line.
 */
export function CellPlaceholder({
  icon,
  twoLines = false,
  width = "w-3/4",
}: {
  icon?: string;
  twoLines?: boolean;
  width?: string;
}) {
  const lines = twoLines ? (
    <div className="flex min-w-0 flex-1 flex-col">
      <SkeletonLine className="w-32 max-w-full text-sm font-medium" />
      <SkeletonLine className="w-48 max-w-full text-xs" />
    </div>
  ) : (
    <SkeletonLine className={cn("max-w-full text-xs", width)} />
  );
  if (!icon) return lines;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <Skeleton className={cn("shrink-0", icon)} />
      {lines}
    </div>
  );
}
