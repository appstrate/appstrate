// SPDX-License-Identifier: Apache-2.0

/** The running turn's clock, like a coding agent's status line. Pure. */

import { formatDuration } from "@appstrate/core/format";

/**
 * The turn's elapsed time in whole seconds, from 1 s on: under it every turn would open on « 0 ms »,
 * and a live clock in tenths would flicker. From a minute on, `formatDuration` already counts whole seconds.
 */
export function turnClock(elapsedMs: number | undefined, lang: string): string | undefined {
  if (elapsedMs === undefined || elapsedMs < 1000) return undefined;
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds >= 60) return formatDuration(seconds * 1000, lang);
  return new Intl.NumberFormat(lang, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
  }).format(seconds);
}

/**
 * When the turn of the message at `index` started, as ISO (a string for `useAuiState`): its user
 * message's creation, the message just before it; the message's own without one.
 */
export function turnStartOf(
  messages: readonly { readonly role: string; readonly createdAt?: Date }[],
  index: number,
): string | undefined {
  const asked = messages[index - 1];
  return (asked?.role === "user" ? asked : messages[index])?.createdAt?.toISOString();
}
