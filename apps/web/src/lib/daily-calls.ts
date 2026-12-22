// SPDX-License-Identifier: Apache-2.0

/** The geometry and the reading of a chart of calls per day (`DailyCallsChart`). */

export interface DailyCalls {
  /** Calendar day, `YYYY-MM-DD`. */
  date: string;
  calls: number;
  failed: number;
}

const ROUND_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10];

/** The axis' top: the smallest round number over `max` whose half is a round whole number too. */
export function scaleTop(max: number): number {
  const half = max / 2;
  if (half <= 1) return 2;
  const unit = 10 ** Math.floor(Math.log10(half));
  const step = ROUND_STEPS.find((s) => s * unit >= half && Number.isInteger(s * unit)) ?? 10;
  return 2 * step * unit;
}

/** Each segment's height, in percent of the plot. */
export function barSegments({ calls, failed }: DailyCalls, top: number) {
  return { succeeded: ((calls - failed) / top) * 100, failed: (failed / top) * 100 };
}

const MAX_TICKS = 4;

/** The days the axis names: the first, the last and evenly spaced ones between. */
export function tickIndexes(days: number): number[] {
  const ticks = Math.min(days, MAX_TICKS);
  return Array.from({ length: ticks }, (_, i) =>
    ticks === 1 ? 0 : Math.round((i * (days - 1)) / (ticks - 1)),
  );
}

export function sumCalls(days: readonly DailyCalls[]): Pick<DailyCalls, "calls" | "failed"> {
  return days.reduce(
    (sum, day) => ({ calls: sum.calls + day.calls, failed: sum.failed + day.failed }),
    { calls: 0, failed: 0 },
  );
}

const NOTABLE_FAILURES = 3;

/**
 * The day with the most failures (the latest of equals) when it stands out: several, at twice the
 * period's own failure rate or more. An integration failing evenly has no such day.
 */
export function standoutDay(days: readonly DailyCalls[]): DailyCalls | null {
  const total = sumCalls(days);
  const worst = days.reduce<DailyCalls | null>(
    (found, day) => (day.failed >= (found?.failed ?? 1) ? day : found),
    null,
  );
  if (!worst || worst.failed < NOTABLE_FAILURES) return null;
  return worst.failed / worst.calls >= (2 * total.failed) / total.calls ? worst : null;
}

/** Where an arrow, Home or End leads from day `index`; `null` for any other key, or a browser's shortcut. */
export function dayAtKey(
  { key, altKey, ctrlKey, metaKey }: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey">,
  index: number,
  last: number,
): number | null {
  if (altKey || ctrlKey || metaKey) return null;
  if (key === "ArrowLeft") return Math.max(0, index - 1);
  if (key === "ArrowRight") return Math.min(last, index + 1);
  if (key === "Home") return 0;
  if (key === "End") return last;
  return null;
}
