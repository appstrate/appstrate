// SPDX-License-Identifier: Apache-2.0

/** A space named on the bar: cut before the title, its tile alone once the header is narrow. */
export const BAR_SPACE = {
  className: "text-muted-foreground max-w-48 min-w-5 shrink-[999999]",
  labelClassName: "@max-3xl/bar:sr-only",
} as const;

/** The ground of a tile that is no package's: a schedule's, a file's. */
export const BAR_TILE_CLASS =
  "bg-muted text-muted-foreground flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4";
