// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { reachSummary, reachSummaryText, sameAxes, type ReachAxes } from "../reach-summary.ts";

await i18nReady;
await i18n.changeLanguage("fr");

const axes = (over: Partial<ReachAxes> = {}): ReachAxes => ({
  personal_spaces: "none",
  all_team_spaces: false,
  ...over,
});
const text = (summary: ReturnType<typeof reachSummary>) =>
  reachSummaryText(i18n.t.bind(i18n), summary, "nulle part");

describe("sameAxes", () => {
  it("compares both axes", () => {
    expect(sameAxes(axes({ personal_spaces: "all" }), axes({ personal_spaces: "all" }))).toBe(true);
    expect(sameAxes(axes(), axes({ all_team_spaces: true }))).toBe(false);
    expect(sameAxes(axes({ personal_spaces: "admins" }), axes({ personal_spaces: "all" }))).toBe(
      false,
    );
  });
});

describe("reachSummary", () => {
  it("counts the chosen team spaces once each, the home never", () => {
    expect(reachSummary(axes(), ["a", "b", "a", "home"], "home")).toEqual({
      personal: "none",
      teams: 2,
    });
    expect(reachSummary(axes(), ["home"], "home").teams).toBe(0);
    expect(reachSummary(axes(), ["a"], null).teams).toBe(1);
  });

  it("names every team space whatever was chosen", () => {
    expect(reachSummary(axes({ all_team_spaces: true }), ["a"], null).teams).toBe("all");
  });
});

describe("reachSummaryText", () => {
  it("says everywhere, or joins the personal and team parts, one rule for every subject", () => {
    expect(text({ personal: "all", teams: "all" })).toBe("Tous les espaces");
    expect(text({ personal: "admins", teams: "all" })).toBe(
      "Espaces personnels des administrateurs · Tous les espaces d'équipe",
    );
    expect(text({ personal: "all", teams: 2 })).toBe(
      "Tous les espaces personnels · 2 espaces d'équipe",
    );
    expect(text({ personal: "none", teams: 1 })).toBe("1 espace d'équipe");
  });

  it("never says nobody for an axis that reaches people, and says the empty case in the caller's words", () => {
    expect(text({ personal: "none", teams: "all" })).toBe("Tous les espaces d'équipe");
    expect(text({ personal: "none", teams: 0 })).toBe("nulle part");
  });
});
