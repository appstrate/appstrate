// SPDX-License-Identifier: Apache-2.0

/**
 * A configuration's row (both models pages and their skeleton): one line from `@xl` of the row's
 * own container (`@container/row`); narrower, the controls go under the text, aligned on it (the
 * logo's `size-8` plus the item's `gap-2.5`).
 */
export const MODEL_ROW_ITEM = "flex-wrap @xl/row:flex-nowrap";
export const MODEL_ROW_ACTIONS =
  "w-full shrink-0 flex-wrap pl-[2.625rem] @xl/row:w-auto @xl/row:flex-nowrap @xl/row:pl-0";
/** The row's own menus, pushed to the end of the second line on a phone. */
export const MODEL_ROW_MENUS = "ml-auto flex items-center gap-2";
