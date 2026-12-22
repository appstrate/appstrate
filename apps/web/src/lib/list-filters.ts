// SPDX-License-Identifier: Apache-2.0

import type { FilterSpec } from "../components/list-toolbar";
import { toggleValue } from "./toggle-value";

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

/** How many values narrow the list, the screen's own defaults included. */
export function narrowingCount(filters: readonly FilterSpec[]): number {
  return filters.reduce(
    (total, { values, everything }) =>
      total + values.filter((value) => value !== everything).length,
    0,
  );
}

/**
 * The filter's values once `value` is picked, `null` when nothing changes. A single choice replaces
 * the one before, and picked again it empties, unless it has a default: it then always holds one.
 */
export function pickedValues(filter: FilterSpec, value: string): string[] | null {
  if (!filter.single) return toggleValue(filter.values, value);
  if (!filter.values.includes(value)) return [value];
  return filter.defaultValues ? null : [];
}

/**
 * Whether a toolbar's filter row is showing. The reader's own toggle (`choice`) wins; until then it
 * is open while something is active, or a filter carries a screen default, ticked or not: a default
 * that appears later (the space filter) must not narrow the list behind a shut row, nor the row
 * vanish when the reader unticks it.
 */
export function filterRowOpen(choice: boolean | null, filters: readonly FilterSpec[]): boolean {
  return choice ?? filters.some((f) => f.values.length > 0 || f.defaultValues !== undefined);
}
