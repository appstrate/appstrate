// SPDX-License-Identifier: Apache-2.0

// Outline treatments start from `variant="outline"`, the primary one from `variant="default"`.
// `h-8 px-2.5 gap-1.5` is shadcn's `size="sm"` tightened to the toolbar's 32px; the stock
// `h-9 px-3 gap-2` would put a taller button next to every one of these.
const TOOLBAR_SIZE = "h-8 gap-1.5 px-2.5";

/** Adjusts the view (Filters, Columns): outline on the canvas, no surface. */
export const TOOLBAR_UTILITY = "h-8 gap-1.5 bg-transparent px-2.5 shadow-none";

/** Acts on the data (create, import, run): keeps a surface. */
export const TOOLBAR_ACTION = `${TOOLBAR_SIZE} bg-card`;

/** The one filled deed of a bar (Activate): the toolbar's size, the variant's own fill. */
export const TOOLBAR_PRIMARY = TOOLBAR_SIZE;

/**
 * A deed on a phone (below `sm`), or in a list's bar too narrow for words, as in a side panel: a 32px
 * square showing its icon alone, so a title, a primary deed and the « Actions » trigger keep one
 * row. The label stays in the accessible name (`TOOLBAR_PHONE_LABEL`), so the deed reads the same
 * on every format.
 */
export const TOOLBAR_PHONE_ICON = "max-sm:size-8 max-sm:p-0 @max-xl/bar:size-8 @max-xl/bar:p-0";
/** Its label: visually hidden there, still its accessible name. */
export const TOOLBAR_PHONE_LABEL = "max-sm:sr-only @max-xl/bar:sr-only";
/** A way out of the page, beside its own deed: its words go first, where a space's name does (`BAR_SPACE`). */
export const TOOLBAR_YIELDING_ICON =
  "max-sm:size-8 max-sm:p-0 @max-3xl/bar:size-8 @max-3xl/bar:p-0";
export const TOOLBAR_YIELDING_LABEL = "max-sm:sr-only @max-3xl/bar:sr-only";
/** What has no place beside its one icon (a trigger's chevron). */
export const TOOLBAR_PHONE_HIDDEN = "max-sm:hidden @max-xl/bar:hidden";

/** An outline control whose state or view is the one shown. */
export const CONTROL_ACTIVE = "border-primary/40 bg-primary/10 text-primary hover:text-primary";
