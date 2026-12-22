// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { barSegments, dayAtKey, scaleTop, tickIndexes } from "../daily-calls.ts";

describe("scaleTop", () => {
  it("is round, holds the busiest day, and has a whole half", () => {
    const tops = [0, 1, 2, 3, 26, 31, 99, 101, 1200, 48211].map((max) => scaleTop(max));
    expect(tops).toEqual([2, 2, 2, 4, 30, 40, 100, 150, 1500, 50000]);
    for (let max = 0; max <= 3000; max += 1) {
      const top = scaleTop(max);
      expect(top).toBeGreaterThanOrEqual(max);
      expect(Number.isInteger(top / 2)).toBe(true);
    }
  });
});

describe("barSegments", () => {
  it("splits a day's bar between its succeeded and its failed calls", () => {
    expect(barSegments({ date: "2026-12-09", calls: 20, failed: 5 }, 40)).toEqual({
      succeeded: 37.5,
      failed: 12.5,
    });
  });
});

describe("tickIndexes", () => {
  it("names the first and the last day and a few between, whatever the period", () => {
    expect(tickIndexes(7)).toEqual([0, 2, 4, 6]);
    expect(tickIndexes(30)).toEqual([0, 10, 19, 29]);
    expect(tickIndexes(90)).toEqual([0, 30, 59, 89]);
    expect(tickIndexes(1)).toEqual([0]);
  });
});

describe("dayAtKey", () => {
  const press = (key: string, held = {}) => ({
    key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    ...held,
  });

  it("leaves the browser its shortcuts (Alt+Left goes back)", () => {
    for (const held of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }])
      expect(dayAtKey(press("ArrowLeft", held), 3, 6)).toBeNull();
  });

  it("moves by a day, to an end, and never out of the period", () => {
    expect(dayAtKey(press("ArrowLeft"), 3, 6)).toBe(2);
    expect(dayAtKey(press("ArrowLeft"), 0, 6)).toBe(0);
    expect(dayAtKey(press("ArrowRight"), 6, 6)).toBe(6);
    expect(dayAtKey(press("Home"), 3, 6)).toBe(0);
    expect(dayAtKey(press("End"), 3, 6)).toBe(6);
    expect(dayAtKey(press("Enter"), 3, 6)).toBeNull();
  });
});
