// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { dayStyle, groupByDay } from "../day-groups";

/** Built from local parts, so the reader's day is the same whatever the machine's zone. */
const at = (year: number, month: number, day: number, hour = 12, minute = 0) =>
  new Date(year, month - 1, day, hour, minute);
const NOW = at(2026, 3, 2, 9);
const grouped = (dates: Date[]) =>
  groupByDay(
    dates.map((date) => date.toISOString()),
    (date) => date,
    NOW,
  ).map(({ day, rows }) => [day, rows.length]);

describe("groupByDay", () => {
  it("cuts at the reader's own midnight", () => {
    expect(grouped([at(2026, 3, 2, 0, 1), at(2026, 3, 1, 23, 59), at(2026, 3, 1, 0, 1)])).toEqual([
      ["2026-03-02", 1],
      ["2026-03-01", 2],
    ]);
  });

  it("keeps one group for a day the next page goes on with", () => {
    const first = [at(2026, 3, 2, 8), at(2026, 2, 28, 20)];
    const second = [at(2026, 2, 28, 7), at(2025, 12, 31)];
    expect(grouped([...first, ...second])).toEqual([
      ["2026-03-02", 1],
      ["2026-02-28", 2],
      ["2025-12-31", 1],
    ]);
  });

  it("counts a date ahead of this clock as today", () => {
    expect(grouped([at(2026, 3, 3, 0, 5), at(2026, 3, 2, 8)])).toEqual([["2026-03-02", 2]]);
  });
});

describe("dayStyle", () => {
  it("names today and yesterday, over a month's end and a year's", () => {
    expect(dayStyle("2026-03-02", NOW)).toBe("today");
    expect(dayStyle("2026-03-01", NOW)).toBe("yesterday");
    expect(dayStyle("2026-02-28", at(2026, 3, 1))).toBe("yesterday");
    expect(dayStyle("2025-12-31", at(2026, 1, 1))).toBe("yesterday");
  });

  it("dates an older day, with its year once it is another one", () => {
    expect(dayStyle("2026-02-28", NOW)).toBe("long");
    expect(dayStyle("2025-12-31", NOW)).toBe("full");
  });
});
