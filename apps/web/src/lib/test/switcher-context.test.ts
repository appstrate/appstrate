// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { mayCreateSpaceIn } from "../switcher-context";

describe("who may create a space", () => {
  const orgs = [
    { id: "org_here", permissions: ["spaces:read"] },
    { id: "org_explored", permissions: ["spaces:read", "spaces:write"] },
  ];

  it("reads the explored organization's own grant, the current one's included", () => {
    expect(mayCreateSpaceIn(orgs, "org_explored")).toBe(true);
    expect(mayCreateSpaceIn(orgs, "org_here")).toBe(false);
  });

  it("refuses an organization the listing does not hold", () => {
    expect(mayCreateSpaceIn(orgs, "org_gone")).toBe(false);
    expect(mayCreateSpaceIn(orgs, null)).toBe(false);
  });
});
