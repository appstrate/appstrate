// SPDX-License-Identifier: Apache-2.0

/** A package's home space said as its owner: the organization, a team, the reader, a departed member. */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import { homeOwnerKind, packageOwner, packageOwnerName } from "../package-owner";

await i18nReady;
await i18n.changeLanguage("fr");

const t = i18n.t.bind(i18n);
const space = (over: Partial<Parameters<typeof packageOwner>[0]> = {}) => ({
  name: "Studio",
  personal: false,
  isDefault: false,
  orphaned_at: null,
  ...over,
});

describe("packageOwner", () => {
  it("says the organization for its default space, whatever the space is called", () => {
    expect(packageOwner(space({ isDefault: true, name: "Général" }), t)).toBe(
      "Appartient à l'organisation",
    );
    expect(packageOwnerName(space({ isDefault: true }), t)).toBe("L'organisation");
  });

  it("names the team for a team space", () => {
    expect(packageOwner(space(), t)).toBe("Appartient à l'équipe Studio");
    expect(packageOwnerName(space(), t)).toBe("L'équipe Studio");
  });

  it("speaks to the reader for their own personal space", () => {
    expect(packageOwner(space({ personal: true, name: "Espace de Ada" }), t)).toBe(
      "Vous appartient",
    );
    expect(packageOwnerName(space({ personal: true }), t)).toBe("Vous");
  });

  it("names a departed member's personal space by its label", () => {
    const orphaned = space({ personal: true, orphaned_at: "2026-11-01T00:00:00Z" });
    const label = t("spaces.personal.orphanedName", { ns: "settings" });
    expect(packageOwner(orphaned, t)).toBe(`Appartient à ${label}`);
    expect(packageOwnerName(orphaned, t)).toBe(label);
  });
});

describe("homeOwnerKind", () => {
  it("sorts a home into personal, organization or team", () => {
    expect(homeOwnerKind({ personal: true, isDefault: false })).toBe("personal");
    expect(homeOwnerKind({ personal: false, isDefault: true })).toBe("organization");
    expect(homeOwnerKind({ personal: false, isDefault: false })).toBe("team");
  });
});
