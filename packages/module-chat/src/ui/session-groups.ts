// SPDX-License-Identifier: Apache-2.0

/**
 * Date buckets of a list, ChatGPT-style: the conversations, the context panel's agents and files.
 * Cut at LOCAL midnights, so "Hier" means the user's yesterday. Boundaries are computed with
 * calendar arithmetic, not `now - 24h`, which would drift across a DST change.
 */

/** The date buckets, in display order. */
export const SESSION_GROUP_KEYS = ["today", "yesterday", "week", "month", "older"] as const;

export type SessionGroupKey = (typeof SESSION_GROUP_KEYS)[number];

/** Each bucket's heading, in the `chat` namespace. */
export const SESSION_GROUP_LABEL_KEY: Record<SessionGroupKey, string> = {
  today: "threads.group.today",
  yesterday: "threads.group.yesterday",
  week: "threads.group.week",
  month: "threads.group.month",
  older: "threads.group.older",
};

/** Local midnight `daysAgo` calendar days before `now`'s day. */
function startOfDay(now: Date, daysAgo: number): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
}

/**
 * Bucket an ISO timestamp. Today ≥ midnight today; yesterday ≥ midnight
 * yesterday; "7 days" ≥ 7 days back; "30 days" ≥ 30 days back; the rest —
 * and an unparseable timestamp — is older. A future timestamp (clock skew)
 * counts as today.
 */
export function sessionGroupKey(iso: string, now: Date): SessionGroupKey {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "older";
  if (at >= startOfDay(now, 0)) return "today";
  if (at >= startOfDay(now, 1)) return "yesterday";
  if (at >= startOfDay(now, 7)) return "week";
  if (at >= startOfDay(now, 30)) return "month";
  return "older";
}

/** Non-empty groups in display order; rows keep their incoming order inside each. */
export function groupByDate<T>(
  rows: readonly T[],
  dateOf: (row: T) => string,
  now: Date,
): { key: SessionGroupKey; rows: T[] }[] {
  const buckets = new Map<SessionGroupKey, T[]>();
  for (const row of rows) {
    const key = sessionGroupKey(dateOf(row), now);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }
  return SESSION_GROUP_KEYS.flatMap((key) => {
    const group = buckets.get(key);
    return group ? [{ key, rows: group }] : [];
  });
}
