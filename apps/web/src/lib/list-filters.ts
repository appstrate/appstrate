// SPDX-License-Identifier: Apache-2.0

import type { FilterSpec } from "../components/list-toolbar";

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value) => b.includes(value));
}

/**
 * Whether the reader filtered: some filter holds values other than the screen's own default (the
 * default ticked, or unticked to none, is not a filter the reader set).
 */
export function readerFiltered(filters: readonly FilterSpec[]): boolean {
  return filters.some(
    (filter) => filter.values.length > 0 && !sameValues(filter.values, filter.defaultValues ?? []),
  );
}

/** The reader's toggle of the filter row, and the filters it was made under (`activeFilters`). */
export interface RowChoice {
  open: boolean;
  under: string;
}

/** What is filtered, as one comparable value; `""` for nothing. */
export function activeFilters(filters: readonly FilterSpec[]): string {
  const active = filters.filter((filter) => filter.values.length > 0);
  return active.length ? JSON.stringify(active.map(({ id, values }) => [id, values])) : "";
}

/**
 * Whether a toolbar's filter row is showing. The reader's own toggle (`choice`) wins, a row they
 * shut until something else is filtered from outside it (a day picked on a chart). Without one it
 * is open while something is active, or a filter carries a screen default, ticked or not: the row
 * must not vanish when the reader unticks it.
 */
export function filterRowOpen(choice: RowChoice | null, filters: readonly FilterSpec[]): boolean {
  const active = activeFilters(filters);
  if (choice && (choice.open || active === "" || active === choice.under)) return choice.open;
  return active !== "" || filters.some((f) => f.defaultValues !== undefined);
}
