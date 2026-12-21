// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { mayActivatePackage, type SpaceGrant } from "../package-permissions.ts";

function grant(overrides: Partial<SpaceGrant> = {}): SpaceGrant {
  return { permissions: [], personal: false, access: "member", ...overrides };
}

describe("mayActivatePackage", () => {
  it("is false while the space list has not resolved", () => {
    expect(mayActivatePackage(undefined, "skill")).toBe(false);
  });

  it("asks for the type's activation grant in the space", () => {
    expect(mayActivatePackage(grant({ permissions: ["skills:write"] }), "skill")).toBe(true);
    expect(mayActivatePackage(grant({ permissions: ["skills:read"] }), "skill")).toBe(false);
  });

  // The server waives the grant for the owner of a personal space (`gateSpacePackageWrite`).
  it("lets the owner of a personal space switch without the grant", () => {
    expect(mayActivatePackage(grant({ personal: true }), "skill")).toBe(true);
    expect(mayActivatePackage(grant({ personal: true, access: "none" }), "skill")).toBe(false);
  });
});
