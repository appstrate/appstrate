// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { dayOfRange, readerTimeZone, usageRange } from "../usage-period.ts";

const TZ = process.env.TZ;
afterEach(() => {
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

describe("readerTimeZone", () => {
  it("keeps an area and location the API takes, and falls back to UTC for the rest", () => {
    expect(readerTimeZone("Europe/Paris")).toBe("Europe/Paris");
    for (const zone of ["Etc/Unknown", "CET", "+02:00", "UTC", undefined]) {
      expect(readerTimeZone(zone === undefined ? "" : zone)).toBe("UTC");
    }
  });
});

describe("usageRange", () => {
  it("covers today and the six local days before it", () => {
    process.env.TZ = "Europe/Paris";
    // 00:30 on 22 December in Paris, still the 21st in UTC.
    const now = Date.parse("2026-12-21T23:30:00Z");
    const range = usageRange("7d", now, "Europe/Paris");
    expect(range.start.toISOString()).toBe("2026-12-15T23:00:00.000Z");
    expect(range.end.getTime()).toBe(now);
  });

  it("starts at midnight on the other side of a clock change", () => {
    process.env.TZ = "Europe/Paris";
    const range = usageRange("30d", Date.parse("2026-11-10T12:00:00Z"), "Europe/Paris");
    // 12 October, still in summer time.
    expect(range.start.toISOString()).toBe("2026-10-11T22:00:00.000Z");
  });

  it("cuts UTC days when the reader's zone was not usable", () => {
    process.env.TZ = "Europe/Paris";
    const range = usageRange("7d", Date.parse("2026-12-21T23:30:00Z"), "UTC");
    expect(range.start.toISOString()).toBe("2026-12-15T00:00:00.000Z");
  });
});

describe("dayOfRange", () => {
  const hours = (range: { start: Date; end: Date } | null) =>
    range && (range.end.getTime() + 1 - range.start.getTime()) / 3_600_000;

  it("covers a day of 23, 24 or 25 hours, both bounds in it", () => {
    process.env.TZ = "Europe/Paris";
    const autumn = usageRange("30d", Date.parse("2026-11-10T12:00:00Z"), "Europe/Paris");
    expect(dayOfRange("2026-10-25", autumn)).toEqual({
      start: new Date("2026-10-24T22:00:00.000Z"),
      end: new Date("2026-10-25T22:59:59.999Z"),
      timeZone: "Europe/Paris",
    });
    expect(hours(dayOfRange("2026-10-25", autumn))).toBe(25);
    expect(hours(dayOfRange("2026-10-26", autumn))).toBe(24);
    const spring = usageRange("30d", Date.parse("2026-04-10T12:00:00Z"), "Europe/Paris");
    expect(hours(dayOfRange("2026-03-29", spring))).toBe(23);
  });

  it("cuts UTC days when the reader's zone was not usable", () => {
    process.env.TZ = "Europe/Paris";
    const range = usageRange("7d", Date.parse("2026-12-21T23:30:00Z"), "UTC");
    expect(dayOfRange("2026-12-20", range)?.start.toISOString()).toBe("2026-12-20T00:00:00.000Z");
  });

  it("ends today now, and holds no day outside the period", () => {
    process.env.TZ = "Europe/Paris";
    const now = Date.parse("2026-12-21T12:00:00Z");
    const range = usageRange("7d", now, "Europe/Paris");
    expect(dayOfRange("2026-12-21", range)?.end.getTime()).toBe(now);
    expect(dayOfRange("2026-12-15", range)?.start).toEqual(range.start);
    for (const day of ["2026-12-14", "2026-12-22", "2026-13-01", "2026-12-1", "", "x"]) {
      expect(dayOfRange(day, range)).toBeNull();
    }
  });
});
