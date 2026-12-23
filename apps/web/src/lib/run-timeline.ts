// SPDX-License-Identifier: Apache-2.0

/** Where the runs of a tree stand in time, on one axis. Pure: the clock is an argument. */

import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";

export type TimedRun = Pick<EnrichedRun, "status" | "started_at" | "completed_at">;

/** In ms since the epoch. */
export interface TimeAxis {
  start: number;
  end: number;
}

/** In percent of the axis. */
export interface RunBar {
  offset: number;
  width: number;
}

export const isInFlight = (run: Pick<TimedRun, "status">) =>
  (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);

/** When a run ended: `now` for one in flight. A run that is over always has its end recorded. */
const endOf = (run: TimedRun, now: number) =>
  isInFlight(run) ? now : Date.parse(run.completed_at!);

/**
 * From the start of the first run, which launched the others, to the last end, or `now` while one
 * of them is in flight. None while that run has no start.
 */
export function timelineAxis(runs: readonly TimedRun[], now: number): TimeAxis | null {
  const startedAt = runs[0]?.started_at;
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  return { start, end: Math.max(start, ...runs.map((run) => endOf(run, now))) };
}

/** The part of `axis` a run took: up to its end while it is in flight, none without a start. */
export function runBar(run: TimedRun, axis: TimeAxis): RunBar | null {
  if (!run.started_at) return null;
  const span = axis.end - axis.start;
  if (span === 0) return { offset: 0, width: 100 };
  // Capped: a browser's clock behind the server's ends the axis before the runs it holds.
  const share = (time: number) => (Math.min(time - axis.start, span) / span) * 100;
  const offset = share(Date.parse(run.started_at));
  return { offset, width: share(endOf(run, axis.end)) - offset };
}
