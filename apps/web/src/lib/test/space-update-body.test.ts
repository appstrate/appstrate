// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  convertToTeamBody,
  domainsChanged,
  spaceAppearanceBody,
  spaceSettingsUpdate,
  visibilityChangeNeedsConfirmation,
} from "../space-update-body.ts";

describe("domainsChanged", () => {
  it("is false for a field left untouched, an added empty row included", () => {
    expect(domainsChanged(["a.com"], ["a.com"])).toBe(false);
    expect(domainsChanged(["a.com"], ["a.com", ""])).toBe(false);
    expect(domainsChanged(["a.com"], [" a.com "])).toBe(false);
  });

  it("is true for an edit, an addition or a removal", () => {
    expect(domainsChanged(["a.com"], ["b.com"])).toBe(true);
    expect(domainsChanged(["a.com"], ["a.com", "b.com"])).toBe(true);
    expect(domainsChanged(["a.com", "b.com"], ["b.com"])).toBe(true);
  });
});

describe("visibilityChangeNeedsConfirmation", () => {
  it("asks before an open space closes, and only then", () => {
    expect(visibilityChangeNeedsConfirmation("open", "closed")).toBe(true);
    expect(visibilityChangeNeedsConfirmation("open", "private")).toBe(true);
    expect(visibilityChangeNeedsConfirmation("closed", "private")).toBe(false);
    expect(visibilityChangeNeedsConfirmation("private", "open")).toBe(false);
  });
});

describe("spaceSettingsUpdate", () => {
  const baseline = {
    name: "Before",
    domains: ["old.test"],
  };
  it("renames with the trimmed name alone, so a personal space accepts it", () => {
    // `visibility` or `default_role` in the body is a 409 `personal_space_immutable`
    // on a personal space, whatever their value.
    expect(spaceSettingsUpdate(baseline, { ...baseline, name: "  After  " })).toEqual({
      name: "After",
    });
  });
  it("combines the edited fields, the domain list without the empty rows of editing", () => {
    const next = { name: "After", domains: [" new.test ", "", "  "] };
    expect(spaceSettingsUpdate(baseline, next)).toEqual({
      name: "After",
      settings: { allowedRedirectDomains: ["new.test"] },
    });
  });
  it("sends nothing for an added empty domain row", () => {
    expect(spaceSettingsUpdate(baseline, { ...baseline, domains: ["old.test", ""] })).toEqual({});
  });
});

describe("spaceAppearanceBody", () => {
  it("sends the icon and the colour each on its own, null clearing it", () => {
    expect(spaceAppearanceBody({ field: "icon", value: "lucide:rocket" })).toEqual({
      icon: "lucide:rocket",
    });
    expect(spaceAppearanceBody({ field: "icon", value: null })).toEqual({ icon: null });
    expect(spaceAppearanceBody({ field: "color", value: "violet" })).toEqual({ color: "violet" });
    expect(spaceAppearanceBody({ field: "color", value: null })).toEqual({ color: null });
  });
});

describe("convertToTeamBody", () => {
  it("sends the typed team name, trimmed, and nothing else", () => {
    expect(convertToTeamBody("  Reprise de Léa ")).toEqual({ name: "Reprise de Léa" });
    expect(Object.keys(convertToTeamBody("Équipe"))).toEqual(["name"]);
  });
});
