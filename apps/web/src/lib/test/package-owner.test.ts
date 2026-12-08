// SPDX-License-Identifier: Apache-2.0

/** A package's home space said as its owner: the organization, a team, the reader, a departed member. */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n";
import { packageOwner, packageOwnerName } from "../package-owner";

await i18nReady;
await i18n.changeLanguage("fr");

type Space = Parameters<typeof packageOwner>[0];
const t = i18n.t.bind(i18n);
const owners = (over: Partial<Space>) => {
  const space = { name: "Studio", personal: false, isDefault: false, orphaned_at: null, ...over };
  return [packageOwner(space, t), packageOwnerName(space, t)];
};

describe("packageOwner, packageOwnerName", () => {
  it("says the organization for its default space, naming the space beside it", () => {
    expect(owners({ isDefault: true, name: "Général" })).toEqual([
      "Appartient à l'organisation",
      "L'organisation (Général)",
    ]);
  });

  it("names the team for a team space", () => {
    expect(owners({})).toEqual(["Appartient à l'équipe Studio", "L'équipe Studio"]);
  });

  it("speaks to the reader for their own personal space", () => {
    expect(owners({ personal: true, name: "Espace de Ada" })).toEqual(["Vous appartient", "Vous"]);
  });

  it("names a departed member's personal space by its label", () => {
    const label = t("spaces.personal.orphanedName", { ns: "settings" });
    expect(owners({ personal: true, orphaned_at: "2026-11-01T00:00:00Z" })).toEqual([
      `Appartient à ${label}`,
      label,
    ]);
  });
});
