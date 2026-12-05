// SPDX-License-Identifier: Apache-2.0

/**
 * Whether an activation asks « Qui peut utiliser » first (`audienceAsked`): only an organization
 * owner or admin, only while nobody chose an audience, and only where the activation either
 * cannot happen without an offer or is the package's first use anywhere.
 */

import { describe, expect, it } from "bun:test";
import { audienceAsked, type LibraryPackageItem } from "../use-library.ts";

function pkg(overrides: Partial<LibraryPackageItem> = {}): LibraryPackageItem {
  return {
    id: "@acme/notes",
    type: "skill",
    source: "local",
    name: "Notes",
    description: "",
    home_space_id: "spc_a",
    home_writable: true,
    home_deletable: true,
    home_shareable: true,
    org_offer: null,
    org_offerable: true,
    active_by_default: false,
    activation: [],
    placements: [{ space_id: "spc_a", via: "home", state: "active", shared_by: null }],
    ...overrides,
  };
}

describe("whether an activation asks the audience first", () => {
  const allowed = { allowed: true, refusal: null };
  const refused = { allowed: false, refusal: "notOffered" as const };
  const unused = { placements: [] };
  const used = pkg();

  it("asks an administrator refused in their personal space", () => {
    expect(audienceAsked(pkg(), refused, undefined)).toBe(true);
  });

  it("asks at the first activation anywhere, and not once a space runs the package", () => {
    expect(audienceAsked(pkg(), allowed, unused)).toBe(true);
    expect(audienceAsked(pkg(), allowed, used)).toBe(false);
    expect(audienceAsked(pkg(), allowed, undefined)).toBe(false);
  });

  it("never asks a reader who may not offer, nor for a package with an audience or a default", () => {
    for (const item of [
      pkg({ org_offerable: false }),
      pkg({ org_offer: { personal_spaces: "admins", all_team_spaces: false } }),
      pkg({ active_by_default: true }),
    ]) {
      expect(audienceAsked(item, refused, undefined)).toBe(false);
      expect(audienceAsked(item, allowed, unused)).toBe(false);
    }
  });
});
