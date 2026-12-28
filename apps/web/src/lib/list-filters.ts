// SPDX-License-Identifier: Apache-2.0

import type { FilterSpec } from "../components/list-toolbar";
import { toggleValue } from "./toggle-value";

/** Whether the reader filtered: some filter holds a value other than the screen's own default. */
export function readerFiltered(filters: readonly FilterSpec[]): boolean {
  return filters.some(({ values, defaultValue }) => values.some((value) => value !== defaultValue));
}

/** How many values narrow the list, the screen's own default included. */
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
  return filter.defaultValue === undefined ? [] : null;
}

/**
 * Whether a toolbar's filter row is showing. The reader's own toggle (`choice`) wins; until then it
 * is open while a filter holds a value, the screen's own default included.
 */
export function filterRowOpen(choice: boolean | null, filters: readonly FilterSpec[]): boolean {
  return choice ?? filters.some((filter) => filter.values.length > 0);
}
