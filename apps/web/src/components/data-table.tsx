// SPDX-License-Identifier: Apache-2.0

/**
 * One table, many column sets: a caller describes its columns and nothing else,
 * so the head band, the row rhythm, the hover, the loading placeholder and the
 * empty state are written once.
 *
 * - **The row is a link, not an `onClick`.** Middle-click, ⌘-click and "copy
 *   link address" are how a run gets opened in a second tab. A cover link
 *   stretches over the whole row (`tr` is `relative`) and the named, focusable
 *   link lives in the first identity cell. THE PRICE: the cover paints over the
 *   other cells, so anything that answers to the pointer — a button, or a
 *   `title` a truncated cell needs readable — has to be RAISED above it
 *   (`relative z-10`) or the row swallows the hover with the click.
 * - **Every column the reader keeps is drawn, at every width.** A table too wide
 *   for its container scrolls sideways; the width never hides a column on its
 *   own, unless the column says so (`wideOnly`). Which columns show is the
 *   reader's call, made in the column menu.
 * - **Columns resize.** Drag the edge of a head, double-click to give the column back its
 *   declared width. The width is the reader's, kept per table (its `label`) and never goes
 *   below the column's declared width. Fixed-size controls, the row's end and the table's last
 *   column have no handle.
 * - **The row's name and its « … » stay in place when the table scrolls**
 *   (`sticky`), so a row is always named and its actions in reach.
 */

import { Fragment, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { cn } from "@appstrate/ui/cn";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@appstrate/ui/components/table";
import { collectionVerdict, type CollectionState } from "./collection";
import { ErrorState } from "./page-states";
import { CellPlaceholder, type RowLink } from "./table-cells";
import { identityColumnIndex } from "../lib/column-visibility";
import { useColumnWidths } from "../stores/column-widths-store";
import { handOver, plainPress } from "@appstrate/ui/row-click";

export interface DataColumn<T> {
  /** Stable handle, independent of the label — a column set is a list of these. */
  id: string;
  /** Column head, already translated. Also the label the column menu lists. */
  header: string;
  /** Drawn instead of `header` when the head is a control rather than a word. */
  headerNode?: ReactNode;
  /**
   * A column whose cells say what they are (a run's status) needs no word above
   * them: the head stays for screen readers and the column menu, but is not drawn.
   */
  hideHeader?: true;
  /** Pixels. A fixed column is exactly this wide; an `elastic` one is never narrower. */
  width: number;
  /**
   * Pixels, while the table is narrower than 32rem (`@lg`), for a cell that
   * does with less there. A width the reader chose applies at every width.
   */
  narrowWidth?: number;
  /** Absent from that narrower table: the other columns already say it in figures. */
  wideOnly?: true;
  /** Takes its share of the room the fixed columns leave. */
  elastic?: boolean;
  /** Always its declared width: its content has one size (an icon), so dragging would only add a gap. */
  resizable?: false;
  /** Numbers, durations and dates read against the right edge. */
  align?: "end";
  /** `link`: the row's, for the column that draws it (`drawsLink`). */
  cell: (row: T, link?: RowLink) => ReactNode;
  /**
   * Drawn before the cell's content, outside the row's link and above its cover: a control of the
   * row itself (the button that unfolds it) and its indentation. Null draws the plain cell.
   */
  lead?: (row: T) => ReactNode;
  /** Drawn under the cell's content, outside the row's link: a link of its own, which raises itself above the cover. */
  under?: (row: T) => ReactNode;
  /**
   * Holds something to act on (a select, a switch, a tick, a button), as opposed
   * to a READ column (text, a badge, a date). Never carries the row's link; the
   * first read column names the row, unless another is marked `identity`.
   */
  control?: boolean;
  /** Names the row though a read column precedes it (a run's status before the run). */
  identity?: true;
  /** Its `cell` draws the row's link, beside a link of its own; else the link wraps the whole content. */
  drawsLink?: true;
  /**
   * What the cell draws while the rows load: `cell`'s shape (its icon, its lines),
   * so a loaded row stands where its placeholder did. One muted line when unset.
   */
  placeholder?: ReactNode;
}

/** Placeholder rows; `cells` replaces a column's own placeholder, by id, where these rows differ. */
interface PlaceholderRows {
  placeholders: number;
  lead?: ReactNode;
  cells?: Record<string, ReactNode>;
}

/** Rows standing for the ones a row is still to show under it: placeholders, or one message. */
export type RowBelow = { muted?: boolean } & (PlaceholderRows | { message: ReactNode });

interface DataTableProps<T> extends CollectionState {
  /** Stable preference key, independent of the translated accessible label. */
  tableId: string;
  columns: DataColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Where the row leads. A row without one is rendered static. */
  rowHref?: (row: T) => string | undefined;
  /**
   * Open an in-place detail. Navigation must keep using rowHref; with both, a plain press opens
   * the detail and the address stays the links' own (a new tab, a copied link).
   */
  rowAction?: (row: T) => void;
  /** A row for which `rowAction` does not apply stays static (a built-in, a locked space). */
  rowActionable?: (row: T) => boolean;
  /** What the row's link is called; left alone it would be announced as its first cell ("#131"). */
  rowLabel?: (row: T) => string;
  /** Router state to carry, e.g. a run number the destination can show before it loads. */
  rowState?: (row: T) => unknown;
  /** The row belongs to the one above it: it takes a ground of its own. */
  rowMuted?: (row: T) => boolean;
  rowBelow?: (row: T) => readonly RowBelow[] | undefined;
  /** Pinned above the first row, inside the frame (e.g. a scheduled next run). */
  banner?: ReactNode;
  /** Names the table for screen readers (never drawn). */
  label: string;
}

/** The row's end (« … »): no head to name it. */
function isRowEnd<T>(column: DataColumn<T>): boolean {
  return !column.header && !column.headerNode;
}

const SKELETON_ROWS = 3;

/** A column's width while the table is narrower than 32rem. */
const narrowOf = <T,>(column: DataColumn<T>) =>
  column.wideOnly ? 0 : (column.narrowWidth ?? column.width);

const px = (value: number) => `${value}px`;
const floorOf = <T,>(columns: DataColumn<T>[], width: (c: DataColumn<T>) => number) =>
  px(columns.reduce((sum, c) => sum + width(c), 0));

/**
 * A size that changes at a 32rem table: two custom properties, the class switching between them
 * (`holdClass`, `widthClass` — Tailwind reads class names as literals).
 */
function responsive(name: string, wide: number, narrow: number): CSSProperties {
  return { [`--dt-${name}`]: px(wide), [`--dt-${name}-narrow`]: px(narrow) };
}

/**
 * Which columns stay in place when the table scrolls sideways: the row's name
 * (with the fixed-width columns before it) and the row's « … ». A name that an
 * elastic column precedes is not held: there is no stable offset to hold it at.
 */
type Hold = { side: "start"; left: number; narrowLeft: number } | { side: "end" };

function heldColumns<T>(columns: DataColumn<T>[]): Map<string, Hold> {
  const held = new Map<string, Hold>();
  const identity = identityColumnIndex(columns);
  if (identity >= 0 && columns.slice(0, identity).every((c) => !c.elastic)) {
    let left = 0;
    let narrowLeft = 0;
    for (const column of columns.slice(0, identity + 1)) {
      held.set(column.id, { side: "start", left, narrowLeft });
      left += column.width;
      narrowLeft += narrowOf(column);
    }
  }
  const end = columns[columns.length - 1];
  if (end && isRowEnd(end)) held.set(end.id, { side: "end" });
  return held;
}

function holdStyle(hold: Hold): CSSProperties {
  if (hold.side === "end") return { right: 0 };
  return hold.left === hold.narrowLeft
    ? { left: hold.left }
    : responsive("left", hold.left, hold.narrowLeft);
}

function holdClass(hold: Hold): string | undefined {
  return hold.side === "start" && hold.left !== hold.narrowLeft
    ? "left-(--dt-left-narrow) @lg/table:left-(--dt-left)"
    : undefined;
}

/** A column the narrow table goes without: no room and nothing seen, its cells still counted. */
const absentClass = <T,>(column: DataColumn<T>) =>
  column.wideOnly && "@max-lg/table:invisible @max-lg/table:p-0";

/** A fixed column's width, switching at a 32rem table when it declares a narrower one. */
function widthStyle<T>(column: DataColumn<T>): CSSProperties | undefined {
  if (column.elastic) return undefined;
  return column.width === narrowOf(column)
    ? { width: column.width }
    : responsive("w", column.width, narrowOf(column));
}

function widthClass<T>(column: DataColumn<T>): string | undefined {
  return !column.elastic && column.width !== narrowOf(column)
    ? "w-(--dt-w-narrow) @lg/table:w-(--dt-w)"
    : undefined;
}

/** Opaque, so what scrolls behind it stays hidden; it follows the row's hover colour. */
const HELD = "sticky z-20 bg-(--dt-surface)";
const HELD_HOVER = "transition-colors group-hover/row:bg-(--dt-surface-hover)";

/** A muted row's own ground: what its held cells and its tiles' rings are painted in follows it. */
const MUTED =
  "bg-(--dt-surface) hover:bg-(--dt-surface) [--dt-surface-hover:color-mix(in_oklab,var(--color-muted)_85%,var(--color-card))] [--dt-surface:color-mix(in_oklab,var(--color-muted)_40%,var(--color-card))]";

function WithLead({ lead, children }: { lead: ReactNode; children: ReactNode }) {
  if (lead == null) return children;
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <div className="relative z-10 flex shrink-0 items-center">{lead}</div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const MAX_COLUMN_WIDTH = 720;

/** What can change width: a column with a head, bar the fixed-size ticks and buttons. */
function isResizable<T>(column: DataColumn<T>): boolean {
  return (
    column.resizable !== false &&
    Boolean(column.header || column.headerNode) &&
    !(column.control && !column.elastic)
  );
}

/**
 * With every column fixed, the browser shares the room left among them all and none keeps its
 * width: when the widths the reader chose leave no elastic column, the last one with a head is it.
 */
function keepOneElastic<T>(columns: DataColumn<T>[], declared: DataColumn<T>[]): DataColumn<T>[] {
  if (columns.some((column) => column.elastic)) return columns;
  const last = declared.filter((column) => isResizable(column) && !column.wideOnly).pop();
  return columns.map((column) => (column.id === last?.id ? { ...column, elastic: true } : column));
}

/** The drag handle on a head's right edge; its parent is the head, whose width is the column's. */
function ResizeHandle({
  name,
  floor,
  onResize,
  onCommit,
  onReset,
}: {
  name: string;
  floor: number;
  /** While the pointer is down. */
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation("common");
  const drag = useRef<{ x: number; width: number; last: number } | null>(null);
  const end = () => {
    const start = drag.current;
    drag.current = null;
    if (start && start.last !== start.width) onCommit(start.last);
  };
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={t("table.resizeColumn", { column: name })}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const width = e.currentTarget.parentElement!.getBoundingClientRect().width;
        drag.current = { x: e.clientX, width, last: width };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (!start) return;
        start.last = Math.min(
          MAX_COLUMN_WIDTH,
          Math.max(floor, Math.round(start.width + e.clientX - start.x)),
        );
        onResize(start.last);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      className="after:bg-border hover:after:bg-primary absolute inset-y-0 right-0 z-10 w-2 cursor-col-resize touch-none select-none after:absolute after:inset-y-2 after:right-0 after:w-px"
    />
  );
}

export function DataTable<T>({
  tableId,
  columns: declared,
  rows,
  rowKey,
  rowHref,
  rowAction,
  rowActionable,
  rowLabel,
  rowState,
  rowMuted,
  rowBelow,
  banner,
  label,
  ...state
}: DataTableProps<T>) {
  const verdict = collectionVerdict(state, rows.length);
  const navigate = useNavigate();
  // The width the reader chose, and the one being dragged until it is let go. A column given a
  // width stops sharing the room: it is exactly that wide.
  const stored = useColumnWidths(tableId);
  const [dragged, setDragged] = useState<{ id: string; width: number } | null>(null);
  // Read off the declared columns: an elastic control stops being elastic once it is dragged, and
  // would lose its handle under the pointer. Not the last one: its right edge is the table's.
  const resizable = new Set(
    declared
      .slice(0, -1)
      .filter(isResizable)
      .map((column) => column.id),
  );
  const columns = keepOneElastic(
    declared.map((column) => {
      if (!resizable.has(column.id)) return column;
      const width = dragged?.id === column.id ? dragged.width : stored.widths[column.id];
      return width
        ? {
            ...column,
            width: Math.max(width, column.width),
            narrowWidth: undefined,
            elastic: false,
          }
        : column;
    }),
    declared,
  );

  // One frame per table: its own card on a page, none inside a surface that is already framed
  // (`INTEGRATED_TABLE_SURFACE`: every modal, a framed detail tab), whose card it shares.
  const frameClass = cn(
    // `isolate`: the held cells (`z-20`) and the resize handles (`z-10`, under
    // the held cells they scroll behind) only outrank what scrolls inside the
    // table, never the shell's sticky header.
    "@container/table isolate overflow-hidden",
    "bg-card rounded-lg border [--dt-surface:var(--color-card)] [[data-table-surface=integrated]_&]:rounded-none [[data-table-surface=integrated]_&]:border-0 [[data-table-surface=integrated]_&]:bg-transparent",
    "[--dt-surface-hover:color-mix(in_oklab,var(--color-muted)_50%,var(--dt-surface))]",
  );

  // The frame.s border is the head.s top rule; only a frameless table draws its own, or the head
  // would stack two lines.
  const headTopRule = "[[data-table-surface=integrated]_&]:border-t";

  // A failure always draws something, whether or not the caller wrote the
  // sentence: folded into `empty` at the call site, a 500 would read as
  // "no runs".
  if (verdict === "error" || verdict === "empty") {
    return (
      <div className={frameClass}>
        {verdict === "error"
          ? (state.error ?? <ErrorState error={state.failure} compact />)
          : state.empty}
      </div>
    );
  }

  const held = heldColumns(columns);
  // The link goes in the identity column, not in column zero: a run list leads
  // with its status, and a catalogue with a tick, which a link would turn into
  // navigation.
  const linkColumn = identityColumnIndex(columns);
  // The cover sits in the first cell that is not held: a `sticky` cell would be its containing
  // block. A static cell leaves the row (`relative`) as the block it stretches over. When every
  // column is held it falls back to the first one: it then covers that cell only, the row's own
  // click does the rest.
  const coverColumn = Math.max(
    0,
    columns.findIndex((c) => !held.has(c.id) && !c.wideOnly),
  );
  // The least room the table needs: under it, it scrolls sideways.
  const floor = {
    "--dt-floor": floorOf(columns, (c) => c.width),
    "--dt-floor-narrow": floorOf(columns, narrowOf),
  } as CSSProperties;
  // An end-aligned column keeps clear of the resize handle: its text sits a little in from the edge.
  const cellClass = (column: DataColumn<T>) =>
    cn("px-3", column.align === "end" && "pr-5", absentClass(column));
  const heldClass = (hold: Hold | undefined, hover = false) =>
    hold && cn(HELD, holdClass(hold), hover && HELD_HOVER);

  /* The data row's own cell box (`py-2`, the content wrapper), so a placeholder taller than the
     row grows it exactly as its cell would. */
  const placeholderRow = (
    key: number,
    { muted, lead, cells = {} }: { muted?: boolean } & Omit<PlaceholderRows, "placeholders"> = {},
  ) => (
    <TableRow
      key={key}
      aria-hidden
      className={cn("border-border/60 h-12 hover:bg-transparent", muted && MUTED)}
    >
      {columns.map((column, i) => (
        <TableCell key={column.id} className={cn(cellClass(column), "py-2")}>
          <WithLead lead={i === linkColumn ? lead : undefined}>
            <div
              className={cn(
                "flex min-w-0 items-center gap-1.5",
                column.align === "end" && "justify-end",
              )}
            >
              {column.id in cells ? cells[column.id] : (column.placeholder ?? <CellPlaceholder />)}
            </div>
          </WithLead>
        </TableCell>
      ))}
    </TableRow>
  );
  const rowsBelow = (below: RowBelow) =>
    "message" in below ? (
      <TableRow className={cn("border-border/60 h-12 hover:bg-transparent", below.muted && MUTED)}>
        <TableCell colSpan={columns.length} className="px-3 py-2">
          {/* In reach when the table scrolls sideways. */}
          <div className="sticky left-3 w-fit max-w-[calc(100cqw-1.5rem)]">{below.message}</div>
        </TableCell>
      </TableRow>
    ) : (
      Array.from({ length: below.placeholders }, (_, i) => placeholderRow(i, below))
    );

  return (
    <div className={frameClass}>
      <Table
        aria-label={label}
        style={floor}
        className="min-w-(--dt-floor-narrow) table-fixed @lg/table:min-w-(--dt-floor)"
      >
        <TableHeader>
          <TableRow className={cn("border-border h-10 hover:bg-transparent", headTopRule)}>
            {columns.map((column) => {
              const hold = held.get(column.id);
              return (
                <TableHead
                  key={column.id}
                  data-column={column.id}
                  style={{ ...widthStyle(column), ...(hold && holdStyle(hold)) }}
                  className={cn(
                    cellClass(column),
                    widthClass(column),
                    !hold && "relative",
                    "text-muted-foreground h-10 truncate text-[0.68rem] font-semibold tracking-[0.05em] uppercase",
                    column.align === "end" ? "text-right" : "text-left",
                    heldClass(hold),
                  )}
                >
                  {column.headerNode ??
                    (column.hideHeader ? (
                      <span className="sr-only">{column.header}</span>
                    ) : (
                      column.header
                    ))}
                  {resizable.has(column.id) && (
                    <ResizeHandle
                      name={column.header}
                      floor={declared.find((c) => c.id === column.id)!.width}
                      onResize={(width) => setDragged({ id: column.id, width })}
                      onCommit={(width) => {
                        stored.set(column.id, width);
                        setDragged(null);
                      }}
                      onReset={() => stored.set(column.id, null)}
                    />
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {banner && (
            <TableRow className="border-border/60 hover:bg-transparent">
              <TableCell colSpan={columns.length}>{banner}</TableCell>
            </TableRow>
          )}
          {verdict === "loading"
            ? Array.from({ length: SKELETON_ROWS }, (_, i) => placeholderRow(i))
            : rows.map((row) => {
                const href = rowHref?.(row);
                const action = rowAction && (rowActionable?.(row) ?? true) ? rowAction : undefined;
                const interactive = Boolean(href || action);
                const open = () =>
                  action ? action(row) : href && navigate(href, { state: rowState?.(row) });
                const link: RowLink | undefined = href
                  ? { to: href, state: rowState?.(row), onClick: action && plainPress(open) }
                  : undefined;
                const namedLink = link && { ...link, "aria-label": rowLabel?.(row) };
                return (
                  <Fragment key={rowKey(row)}>
                    <TableRow
                      className={cn(
                        // `--tile-ring`: the row's ground, which stacked tiles in its cells ring
                        // themselves in.
                        "group/row border-border/60 relative h-12 [--tile-ring:var(--dt-surface)] hover:bg-transparent",
                        rowMuted?.(row) && MUTED,
                        interactive &&
                          "cursor-pointer hover:bg-(--dt-surface-hover) hover:[--tile-ring:var(--dt-surface-hover)]",
                      )}
                      onClick={interactive ? (e) => handOver(e, open) : undefined}
                    >
                      {columns.map((column, i) => {
                        const hold = held.get(column.id);
                        const content = (
                          <div
                            className={cn(
                              "flex min-w-0 items-center gap-1.5",
                              column.align === "end" && "justify-end",
                            )}
                          >
                            {column.cell(row, i === linkColumn ? namedLink : undefined)}
                          </div>
                        );
                        return (
                          <TableCell
                            key={column.id}
                            data-column={column.id}
                            style={hold && holdStyle(hold)}
                            className={cn(cellClass(column), "py-2", heldClass(hold, interactive))}
                          >
                            {i === coverColumn && link && (
                              <Link
                                {...link}
                                tabIndex={-1}
                                aria-hidden
                                className="absolute inset-0"
                              />
                            )}
                            {i === coverColumn && !href && action && (
                              <button
                                type="button"
                                aria-label={rowLabel?.(row) ?? rowKey(row)}
                                onClick={() => action(row)}
                                className="focus-visible:outline-ring absolute inset-0 cursor-pointer rounded-none bg-transparent p-0 hover:bg-transparent focus-visible:outline-2 focus-visible:-outline-offset-2"
                              />
                            )}
                            <WithLead lead={column.lead?.(row)}>
                              {i === linkColumn && namedLink && !column.drawsLink ? (
                                <Link {...namedLink} className="relative block min-w-0">
                                  {content}
                                </Link>
                              ) : (
                                content
                              )}
                              {column.under?.(row)}
                            </WithLead>
                          </TableCell>
                        );
                      })}
                    </TableRow>
                    {rowBelow?.(row)?.map((each, i) => (
                      <Fragment key={i}>{rowsBelow(each)}</Fragment>
                    ))}
                  </Fragment>
                );
              })}
        </TableBody>
      </Table>
    </div>
  );
}
