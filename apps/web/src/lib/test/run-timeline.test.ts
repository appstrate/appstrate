// SPDX-License-Identifier: Apache-2.0

/** Where each run of a tree stands on the one axis they share. */

import { describe, expect, it } from "bun:test";
import { runBar, timelineAxis, type TimedRun } from "../run-timeline.ts";

const at = (seconds: number) => new Date(Date.UTC(2026, 6, 1, 10) + seconds * 1000).toISOString();
const ms = (seconds: number) => Date.parse(at(seconds));
const run = (start: number | null, end: number | null, over: Partial<TimedRun> = {}): TimedRun => ({
  status: end === null ? "running" : "success",
  started_at: start === null ? null : at(start),
  completed_at: end === null ? null : at(end),
  duration: null,
  ...over,
});
const LONG_AFTER = ms(9000);

describe("timelineAxis", () => {
  it("goes from the current run's start to the last end, one that outlived it included", () => {
    expect(timelineAxis([run(0, 60), run(10, 80), run(20, 30)], LONG_AFTER)).toEqual({
      start: ms(0),
      end: ms(80),
    });
  });

  it("goes to now while one run is in flight, whatever the others ended", () => {
    expect(timelineAxis([run(0, 60), run(10, null)], ms(100))).toEqual({
      start: ms(0),
      end: ms(100),
    });
    // A run still waiting to start is in flight too.
    const waiting = run(null, null, { status: "pending" });
    expect(timelineAxis([run(0, 60), waiting], ms(100))?.end).toBe(ms(100));
  });

  it("never ends before it starts, for a clock behind the server's", () => {
    expect(timelineAxis([run(50, null)], ms(20))).toEqual({ start: ms(50), end: ms(50) });
  });

  it("is none while the current run has no start", () => {
    expect(timelineAxis([run(null, null, { status: "pending" })], ms(5))).toBeNull();
    expect(timelineAxis([], ms(5))).toBeNull();
  });
});

describe("runBar", () => {
  const axis = { start: ms(0), end: ms(200) };

  it("is the share of the axis the run took, from its start", () => {
    expect(runBar(run(0, 200), axis)).toEqual({ offset: 0, width: 100 });
    expect(runBar(run(50, 150), axis)).toEqual({ offset: 25, width: 50 });
  });

  it("reads the end off the duration when the row has no end", () => {
    const row = run(50, null, { status: "failed", duration: 100_000 });
    expect(runBar(row, axis)).toEqual({ offset: 25, width: 50 });
  });

  it("goes on to the end of the axis while the run is in flight", () => {
    expect(runBar(run(150, null), axis)).toEqual({ offset: 75, width: 25 });
  });

  it("is none for a run that never started", () => {
    expect(runBar(run(null, null, { status: "pending" }), axis)).toBeNull();
    expect(runBar(run(null, 60, { status: "cancelled" }), axis)).toBeNull();
  });

  it("has no length for a run that took none, and fills an axis that has none", () => {
    expect(runBar(run(50, 50), axis)).toEqual({ offset: 25, width: 0 });
    expect(runBar(run(0, 0), { start: ms(0), end: ms(0) })).toEqual({ offset: 0, width: 100 });
  });

  it("stays on the axis, for a row that says it started before it or ended after", () => {
    expect(runBar(run(-50, 100), axis)).toEqual({ offset: 0, width: 50 });
    expect(runBar(run(100, 400), axis)).toEqual({ offset: 50, width: 50 });
  });
});
