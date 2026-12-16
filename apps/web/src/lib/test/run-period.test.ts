// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { periodStartDate } from "../run-period";

describe("periodStartDate", () => {
  const now = Date.parse("2026-12-16T12:00:00.000Z");

  it("counts each period back from now, as the RFC 3339 instant the endpoint takes", () => {
    expect(periodStartDate("24h", now)).toBe("2026-12-15T12:00:00.000Z");
    expect(periodStartDate("7d", now)).toBe("2026-12-09T12:00:00.000Z");
    expect(periodStartDate("30d", now)).toBe("2026-11-16T12:00:00.000Z");
  });
});
