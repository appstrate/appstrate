// SPDX-License-Identifier: Apache-2.0

/** Days are the reader's own, cut at local midnights. */

const pad = (part: number) => String(part).padStart(2, "0");

function localDay(at: Date, daysAgo = 0): string {
  const day = new Date(at.getFullYear(), at.getMonth(), at.getDate() - daysAgo);
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/** A day the next page goes on with stays one group; a date ahead of `now` (clock skew) is today. */
export function groupByDay<T>(
  rows: readonly T[],
  dateOf: (row: T) => string,
  now: Date,
): { day: string; rows: T[] }[] {
  const today = localDay(now);
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const own = localDay(new Date(dateOf(row)));
    const day = own > today ? today : own;
    const group = groups.get(day);
    if (group) group.push(row);
    else groups.set(day, [row]);
  }
  return [...groups].map(([day, grouped]) => ({ day, rows: grouped }));
}

export function dayStyle(day: string, now: Date): "today" | "yesterday" | "long" | "full" {
  const today = localDay(now);
  if (day === today) return "today";
  if (day === localDay(now, 1)) return "yesterday";
  return day.slice(0, 4) === today.slice(0, 4) ? "long" : "full";
}
