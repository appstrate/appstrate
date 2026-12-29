// SPDX-License-Identifier: Apache-2.0

import { formatDuration } from "@appstrate/core/format";

/**
 * A running turn's elapsed time in whole seconds, from 1 s on: under it every turn would open on
 * « 0 ms », and a live clock in tenths would flicker. From a minute on, `formatDuration` already
 * counts whole seconds.
 */
export function turnClock(elapsedMs: number | undefined, locale: string): string | undefined {
  if (elapsedMs === undefined || elapsedMs < 1000) return undefined;
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds >= 60) return formatDuration(seconds * 1000, locale);
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
  }).format(seconds);
}
