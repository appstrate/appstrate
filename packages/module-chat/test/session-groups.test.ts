// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { groupByDate, sessionGroupKey } from "../src/ui/session-groups.ts";

// Wednesday 2026-11-18 15:30 local.
const now = new Date(2026, 10, 18, 15, 30);
const at = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).toISOString();

const row = (id: string, at: string) => ({ id, at });

describe("sessionGroupKey", () => {
  it("cuts at local midnight", () => {
    expect(sessionGroupKey(at(2026, 11, 18, 0, 0), now)).toBe("today");
    expect(sessionGroupKey(at(2026, 11, 17, 23, 59), now)).toBe("yesterday");
    expect(sessionGroupKey(at(2026, 11, 17, 0, 0), now)).toBe("yesterday");
    expect(sessionGroupKey(at(2026, 11, 16, 23, 59), now)).toBe("week");
  });

  it("covers the previous 7 and 30 days by calendar day", () => {
    expect(sessionGroupKey(at(2026, 11, 11, 0, 0), now)).toBe("week");
    expect(sessionGroupKey(at(2026, 11, 10, 23, 59), now)).toBe("month");
    expect(sessionGroupKey(at(2026, 10, 19, 0, 0), now)).toBe("month");
    expect(sessionGroupKey(at(2026, 10, 18, 23, 59), now)).toBe("older");
  });

  it("treats the future as today and garbage as older", () => {
    expect(sessionGroupKey(at(2026, 11, 20), now)).toBe("today");
    expect(sessionGroupKey("", now)).toBe("older");
  });
});

describe("groupByDate", () => {
  it("returns only non-empty groups, in display order, keeping row order", () => {
    const groups = groupByDate(
      [
        row("a", at(2026, 11, 18, 9)),
        row("b", at(2026, 11, 18, 8)),
        row("c", at(2026, 11, 17, 12)),
        row("d", at(2026, 1, 1)),
      ],
      (r) => r.at,
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(["today", "yesterday", "older"]);
    expect(groups[0]!.rows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("is empty for no rows", () => {
    expect(groupByDate([], String, now)).toEqual([]);
  });
});
