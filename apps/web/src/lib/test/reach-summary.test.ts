// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import type { ReachAxes } from "../reach-axes.ts";
import { homeOnlyText, reachSummaryText } from "../reach-summary.ts";

await i18nReady;
await i18n.changeLanguage("fr");

const axes = (over: Partial<ReachAxes> = {}): ReachAxes => ({
  all_personal_spaces: false,
  all_team_spaces: false,
  ...over,
});
const text = (a: ReachAxes, space_ids: string[] = []) =>
  reachSummaryText(i18n.t.bind(i18n), { ...a, space_ids }, "nulle part");

describe("reachSummaryText", () => {
  it("says everywhere, or joins the personal and team parts, one rule for every subject", () => {
    expect(text(axes({ all_personal_spaces: true, all_team_spaces: true }))).toBe(
      "Tous les espaces",
    );
    expect(text(axes({ all_personal_spaces: true }), ["a", "b"])).toBe(
      "Tous les espaces personnels · 2 espaces d'équipe",
    );
    expect(text(axes(), ["a"])).toBe("1 espace d'équipe");
  });

  it("counts the chosen team spaces, and none when all are reached", () => {
    expect(text(axes(), ["a", "b"])).toBe("2 espaces d'équipe");
    expect(text(axes({ all_team_spaces: true }), ["a"])).toBe("Tous les espaces d'équipe");
  });

  it("never says nobody for an axis that reaches people, and says the empty case in the caller's words", () => {
    expect(text(axes({ all_team_spaces: true }))).toBe("Tous les espaces d'équipe");
    expect(text(axes())).toBe("nulle part");
  });
});

describe("homeOnlyText", () => {
  it("names the home the subject keeps, else says its own space alone", () => {
    const t = i18n.t.bind(i18n);
    expect(homeOnlyText(t, { name: "Studio" })).toBe("Studio uniquement");
    expect(homeOnlyText(t, { name: "x", personal: true })).toBe(
      `${i18n.t("settings:spaces.personal.title")} uniquement`,
    );
    expect(homeOnlyText(t, null)).toBe("Son espace seulement");
  });
});
