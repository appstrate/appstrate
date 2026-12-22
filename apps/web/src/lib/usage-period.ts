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
  /** A chosen day's last instant; a period runs up to now. */
  end?: Date;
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

/**
 * From midnight of the first day, in `timeZone` (`readerTimeZone`): the same all day long, since the
 * reads are cached under it.
 */
export function usageRange(period: UsagePeriod, now: number, timeZone: string): UsageRange {
  const today = new Date(now);
  const back = USAGE_PERIOD_DAYS[period] - 1;
  const start =
    timeZone === "UTC"
      ? midnight(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back, timeZone)
      : midnight(today.getFullYear(), today.getMonth(), today.getDate() - back, timeZone);
  return { start, timeZone };
}

function midnight(year: number, month: number, day: number, timeZone: string): Date {
  return timeZone === "UTC" ? new Date(Date.UTC(year, month, day)) : new Date(year, month, day);
}

/** The whole of calendar day `date` (`YYYY-MM-DD`); `null` outside the period, or for no such date. */
export function dayOfPeriod(
  date: string,
  period: UsagePeriod,
  now: number,
  timeZone: string,
): UsageRange | null {
  const [year, month, day] = date.split("-").map(Number);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !year || !month || !day) return null;
  // The 31st of February rolls over to March.
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
  const start = midnight(year, month - 1, day, timeZone);
  if (start < usageRange(period, now, timeZone).start || start.getTime() > now) return null;
  // The API takes both bounds in.
  const end = new Date(midnight(year, month - 1, day + 1, timeZone).getTime() - 1);
  return { start, end, timeZone };
}
