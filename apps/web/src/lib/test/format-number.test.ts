// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import { failureRate, formatNumber } from "../format-number";

await i18nReady;

// The i18n instance is shared by every suite of the run, and they expect French.
afterAll(async () => {
  await i18n.changeLanguage("fr");
});

describe("formatNumber", () => {
  it("groups digits the way the interface language does", async () => {
    await i18n.changeLanguage("en");
    expect(formatNumber(1234567)).toBe("1,234,567");
    await i18n.changeLanguage("fr");
    expect(formatNumber(1234567)).toBe("1 234 567");
  });
});

describe("failureRate", () => {
  const rate = (failed: number, calls: number) =>
    failureRate({ calls, failed }).replace(/[\u00a0\u202f]/g, " ");

  it("rounds to one decimal", () => {
    expect(rate(30, 1200)).toBe("2,5 %");
    expect(rate(0, 10)).toBe("0 %");
    expect(rate(10, 10)).toBe("100 %");
  });

  it("never says none over a failure, nor all over a success", () => {
    expect(rate(1, 10_000)).toBe("< 0,1 %");
    expect(rate(9_999, 10_000)).toBe("> 99,9 %");
    expect(rate(1, 1_000)).toBe("0,1 %");
  });
});
