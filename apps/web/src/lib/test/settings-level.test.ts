// SPDX-License-Identifier: Apache-2.0

/**
 * The levels « Niveau » offers for a package's two-level settings: the organization's where
 * « Tous les espaces » is offered, then the package's spaces granting the section's permission, the
 * level shown following the mode.
 */

import { describe, expect, it } from "bun:test";
import { ORGANIZATION_LEVEL, settingsLevels } from "../settings-level.ts";

const space = (id: string, permissions: string[]) => ({
  id,
  access: "member",
  permissions: ["agents:read", ...permissions],
  shows_studio: true,
});

const SPACES = [
  space("spc_a", ["agents:configure"]),
  space("spc_b", ["agents:configure"]),
  space("spc_c", []),
];

const levels = (overrides: Partial<Parameters<typeof settingsLevels>[0]> = {}) =>
  settingsLevels({
    spaces: SPACES,
    spaceIds: ["spc_a", "spc_b", "spc_c"],
    permission: "agents:configure",
    workingSpaceId: "spc_a",
    overview: false,
    ...overrides,
  });

describe("settingsLevels", () => {
  it("offers the organization, then the package's spaces granting the permission", () => {
    const result = levels();
    expect(result.organization).toBe(true);
    expect(result.spaces.map((s) => s.id)).toEqual(["spc_a", "spc_b"]);
    expect(result.offered).toBe(true);
  });

  it("shows the organization in the mode, the working space out of it", () => {
    expect(levels({ overview: true }).selected).toBe(ORGANIZATION_LEVEL);
    expect(levels().selected).toBe("spc_a");
  });

  it("lists the working space out of the mode even where it does not grant the permission", () => {
    expect(levels({ workingSpaceId: "spc_c" }).spaces.map((s) => s.id)).toEqual([
      "spc_a",
      "spc_b",
      "spc_c",
    ]);
    // CONTROL: in the mode it is not the level shown, so it is not listed.
    expect(levels({ workingSpaceId: "spc_c", overview: true }).spaces.map((s) => s.id)).toEqual([
      "spc_a",
      "spc_b",
    ]);
  });

  it("leaves out the spaces the package is not placed in", () => {
    expect(levels({ spaceIds: ["spc_b"] }).spaces.map((s) => s.id)).toEqual(["spc_a", "spc_b"]);
    expect(
      levels({ spaceIds: ["spc_b"], workingSpaceId: "spc_b" }).spaces.map((s) => s.id),
    ).toEqual(["spc_b"]);
  });

  it("is not offered with nothing to choose: one space and no organization level", () => {
    const single = [space("spc_a", ["agents:configure"])];
    const result = levels({ spaces: single, spaceIds: ["spc_a"] });
    expect(result.organization).toBe(false);
    expect(result.offered).toBe(false);
  });

  it("is offered with two spaces and no organization level", () => {
    // Neither space grants a list's own permission: « Tous les espaces » is not offered.
    const bare = [
      { id: "spc_a", access: "member", permissions: ["agents:configure"], shows_studio: true },
      { id: "spc_b", access: "member", permissions: ["agents:configure"], shows_studio: true },
    ];
    const result = levels({ spaces: bare, spaceIds: ["spc_a", "spc_b"] });
    expect(result.organization).toBe(false);
    expect(result.offered).toBe(true);
  });

  it("offers nothing before the space listing answers", () => {
    const result = levels({ spaces: undefined });
    expect(result.organization).toBe(false);
    expect(result.spaces).toEqual([]);
    expect(result.offered).toBe(false);
  });
});
