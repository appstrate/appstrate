// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { reachSummaryText, sameAxes, type ReachAxes } from "../reach-summary.ts";

await i18nReady;
await i18n.changeLanguage("fr");

const axes = (over: Partial<ReachAxes> = {}): ReachAxes => ({
  personal_spaces: "none",
  all_team_spaces: false,
  ...over,
});
const text = (a: ReachAxes, chosen: string[] = [], home: string | null = null) =>
  reachSummaryText(i18n.t.bind(i18n), a, chosen, home, "nulle part");

describe("sameAxes", () => {
  it("compares both axes", () => {
    expect(sameAxes(axes({ personal_spaces: "all" }), axes({ personal_spaces: "all" }))).toBe(true);
    expect(sameAxes(axes(), axes({ all_team_spaces: true }))).toBe(false);
    expect(sameAxes(axes({ personal_spaces: "admins" }), axes({ personal_spaces: "all" }))).toBe(
      false,
    );
  });
});

describe("reachSummaryText", () => {
  it("says everywhere, or joins the personal and team parts, one rule for every subject", () => {
    expect(text(axes({ personal_spaces: "all", all_team_spaces: true }))).toBe("Tous les espaces");
    expect(text(axes({ personal_spaces: "admins", all_team_spaces: true }))).toBe(
      "Espaces personnels des administrateurs · Tous les espaces d'équipe",
    );
    expect(text(axes({ personal_spaces: "all" }), ["a", "b"])).toBe(
      "Tous les espaces personnels · 2 espaces d'équipe",
    );
    expect(text(axes(), ["a"])).toBe("1 espace d'équipe");
  });

  it("counts the chosen team spaces once each, the home never, and none when all are reached", () => {
    expect(text(axes(), ["a", "b", "a", "home"], "home")).toBe("2 espaces d'équipe");
    expect(text(axes({ all_team_spaces: true }), ["a"])).toBe("Tous les espaces d'équipe");
  });

  it("never says nobody for an axis that reaches people, and says the empty case in the caller's words", () => {
    expect(text(axes({ all_team_spaces: true }))).toBe("Tous les espaces d'équipe");
    expect(text(axes())).toBe("nulle part");
    expect(text(axes(), ["home"], "home")).toBe("nulle part");
  });
});
