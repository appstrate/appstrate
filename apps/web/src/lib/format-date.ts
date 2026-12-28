// SPDX-License-Identifier: Apache-2.0

import { formatRelativeTime as formatRelativeTimeIn } from "@appstrate/core/format";
import i18n from "../i18n";

type DateGranularity = "date" | "datetime" | "seconds";

/**
 * Uses the active i18n language. null/undefined → em-dash.
 * `timeZone`: an IANA zone, read in and named next to the time (« 15/10/2026 03:00 UTC »);
 * without it, the browser's zone, unnamed.
 */
export function formatDateField(
  dateStr: string | Date | number | null | undefined,
  granularity: DateGranularity = "datetime",
  timeZone?: string | null,
): string {
  if (dateStr === null || dateStr === undefined) return "—";
  try {
    const d = dateStr instanceof Date ? dateStr : new Date(dateStr);
    if (Number.isNaN(d.getTime())) return String(dateStr);
    const options: Intl.DateTimeFormatOptions = {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    };
    if (granularity !== "date") {
      options.hour = "2-digit";
      options.minute = "2-digit";
      if (granularity === "seconds") options.second = "2-digit";
      if (timeZone) {
        options.timeZone = timeZone;
        options.timeZoneName = "short";
      }
    }
    return d.toLocaleString(i18n.language, options);
  } catch {
    return String(dateStr);
  }
}

const DAY_STYLES = {
  short: { day: "numeric", month: "short" },
  long: { weekday: "long", day: "numeric", month: "long" },
  full: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

/**
 * A day in words: « 22 nov. », « mardi 9 décembre » when `long`, its year too when `full`. A
 * calendar date (`YYYY-MM-DD`) parses as midnight UTC, so it is read in `UTC` or the day before
 * would show; `null` reads a moment in the reader's own zone.
 */
export function formatDay(
  day: string | Date,
  style: keyof typeof DAY_STYLES,
  timeZone: string | null = "UTC",
): string {
  return new Intl.DateTimeFormat(i18n.language, {
    ...DAY_STYLES[style],
    timeZone: timeZone ?? undefined,
  }).format(new Date(day));
}

/** The time of day alone, in the reader's own zone: « 20:13 ». */
export function formatTime(at: string | Date): string {
  return new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" }).format(
    new Date(at),
  );
}

/** `formatRelativeTime` of `@appstrate/core/format` on an ISO date, in the interface's language. */
export function formatRelativeTime(
  at: string,
  now: number,
  style?: Intl.RelativeTimeFormatStyle,
): string {
  return formatRelativeTimeIn(Date.parse(at), now, i18n.language, style);
}

/**
 * How soon a scheduled run fires. A time already past reads « maintenant »:
 * the scheduler has not picked the run up yet, not missed it.
 */
export function formatTimeUntil(at: string, now: number): string {
  return formatRelativeTimeIn(Math.max(Date.parse(at), now), now, i18n.language);
}

/** A scheduled run read both ways: « dans 3 h · 22/11/2026 09:00 UTC ». */
export function formatScheduledAt(at: string, timeZone: string, now: number): string {
  return `${formatTimeUntil(at, now)} · ${formatDateField(at, "datetime", timeZone)}`;
}
