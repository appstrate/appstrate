// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { dayOfPeriod, readerTimeZone, usageRange } from "../usage-period.ts";

const TZ = process.env.TZ;
afterEach(() => {
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

describe("readerTimeZone", () => {
  it("keeps an area and location the API takes, and falls back to UTC for the rest", () => {
    expect(readerTimeZone("Europe/Paris")).toBe("Europe/Paris");
    for (const zone of ["Etc/Unknown", "CET", "+02:00", "UTC"])
      expect(readerTimeZone(zone)).toBe("UTC");
  });
});

describe("usageRange", () => {
  it("covers today and the six local days before it", () => {
    process.env.TZ = "Europe/Paris";
    // 00:30 on 22 December in Paris, still the 21st in UTC.
    const now = Date.parse("2026-12-21T23:30:00Z");
    const range = usageRange("7d", now, "Europe/Paris");
    expect(range.start.toISOString()).toBe("2026-12-15T23:00:00.000Z");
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

describe("dayOfPeriod", () => {
  const PARIS = "Europe/Paris";
  const hours = (date: string, now: string) => {
    const { start, end } = dayOfPeriod(date, "30d", Date.parse(now), PARIS)!;
    return (end!.getTime() + 1 - start.getTime()) / 3_600_000;
  };

  it("covers a day of 23, 24 or 25 hours, both bounds in it", () => {
    process.env.TZ = PARIS;
    const autumn = "2026-11-10T12:00:00Z";
    expect(dayOfPeriod("2026-10-25", "30d", Date.parse(autumn), PARIS)).toEqual({
      start: new Date("2026-10-24T22:00:00.000Z"),
      end: new Date("2026-10-25T22:59:59.999Z"),
      timeZone: PARIS,
    });
    expect(hours("2026-10-25", autumn)).toBe(25);
    expect(hours("2026-10-26", autumn)).toBe(24);
    expect(hours("2026-03-29", "2026-04-10T12:00:00Z")).toBe(23);
  });

  it("cuts UTC days when the reader's zone was not usable", () => {
    process.env.TZ = PARIS;
    const day = dayOfPeriod("2026-12-20", "7d", Date.parse("2026-12-21T23:30:00Z"), "UTC");
    expect(day?.start.toISOString()).toBe("2026-12-20T00:00:00.000Z");
  });

  it("holds the whole of today, and no day outside the period", () => {
    process.env.TZ = PARIS;
    const at = (date: string) => dayOfPeriod(date, "7d", Date.parse("2026-12-21T12:00:00Z"), PARIS);
    expect(at("2026-12-21")?.end).toEqual(new Date("2026-12-21T22:59:59.999Z"));
    expect(at("2026-12-15")?.start).toEqual(new Date("2026-12-14T23:00:00.000Z"));
    for (const date of ["2026-12-14", "2026-12-22", "2026-13-01", "2026-12-1", "", "x"])
      expect(at(date)).toBeNull();
  });
});
