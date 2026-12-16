// SPDX-License-Identifier: Apache-2.0

/**
 * The periods a run list narrows to, counted back from the moment a page is asked for. The URL
 * holds the period (`?period=7d`), never a date: a link keeps meaning « the last 7 days ».
 */
export const RUN_PERIODS = ["24h", "7d", "30d"] as const;
export type RunPeriod = (typeof RUN_PERIODS)[number];

const HOUR_MS = 3_600_000;
const PERIOD_MS: Record<RunPeriod, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
};

/** The `start_date` the runs endpoints take (RFC 3339, `Z`) for `period` as of `now`. */
export function periodStartDate(period: RunPeriod, now: number): string {
  return new Date(now - PERIOD_MS[period]).toISOString();
}
