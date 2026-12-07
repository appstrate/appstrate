// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { sameAxes, type ReachAxes } from "../reach-axes.ts";

const axes = (over: Partial<ReachAxes> = {}): ReachAxes => ({
  personal_spaces: "none",
  all_team_spaces: false,
  ...over,
});

describe("sameAxes", () => {
  it("compares both axes", () => {
    expect(sameAxes(axes({ personal_spaces: "all" }), axes({ personal_spaces: "all" }))).toBe(true);
    expect(sameAxes(axes(), axes({ all_team_spaces: true }))).toBe(false);
    expect(sameAxes(axes({ personal_spaces: "admins" }), axes({ personal_spaces: "all" }))).toBe(
      false,
    );
  });
});
