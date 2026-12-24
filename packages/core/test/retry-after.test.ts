// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { retryAfterSeconds } from "../src/retry-after.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");

describe("retryAfterSeconds", () => {
  it.each([
    ["delay-seconds", "42", 42],
    ["zero", "0", 0],
    ["surrounding spaces", " 7 ", 7],
    ["an HTTP-date", "Thu, 01 Jan 2026 00:01:30 GMT", 90],
    ["a date already past", "Wed, 31 Dec 2025 23:00:00 GMT", 0],
    ["a wait over a day, capped", "999999", 86_400],
    ["digits past what a number holds, capped", "9".repeat(400), 86_400],
  ])("reads %s", (_, header, seconds) => {
    expect(retryAfterSeconds(header, NOW)).toBe(seconds);
  });

  it("caps at the longest wait its caller takes", () => {
    expect(retryAfterSeconds("999999", NOW, 200_000)).toBe(200_000);
    expect(retryAfterSeconds("97879", NOW, 200_000)).toBe(97_879);
  });

  it.each([
    ["no header", null],
    ["an empty value", ""],
    ["a word", "soon"],
    ["a negative number", "-5"],
    ["a decimal", "1.5"],
    ["an ISO date", "2026-01-01"],
  ])("reads nothing from %s", (_, header) => {
    expect(retryAfterSeconds(header, NOW)).toBeUndefined();
  });
});
