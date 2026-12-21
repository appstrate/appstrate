// SPDX-License-Identifier: Apache-2.0

/**
 * The periods an integration's usage is read over: whole calendar days of the reader's, today
 * included, unlike a run list's rolling hours (`run-period.ts`).
 */

export const USAGE_PERIODS = ["7d", "30d", "90d"] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];
export const USAGE_PERIOD_DAYS: Record<UsagePeriod, number> = { "7d": 7, "30d": 30, "90d": 90 };

export interface UsageRange {
  start: Date;
  end: Date;
  /** The zone the API cuts the days in. */
  timeZone: string;
}

/**
 * The browser's zone when the API takes it, an `Area/Location` name it can read, else `UTC`: a
 * browser that cannot tell reports an offset, an abbreviation or `Etc/Unknown`.
 */
export function readerTimeZone(
  zone: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (!zone?.includes("/")) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/** From midnight of the first day, in `timeZone` (`readerTimeZone`), to `now`. */
export function usageRange(period: UsagePeriod, now: number, timeZone: string): UsageRange {
  const end = new Date(now);
  const back = USAGE_PERIOD_DAYS[period] - 1;
  const start =
    timeZone === "UTC"
      ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - back))
      : new Date(end.getFullYear(), end.getMonth(), end.getDate() - back);
  return { start, end, timeZone };
}
