// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { readerTimeZone, usageRange } from "../usage-period.ts";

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
