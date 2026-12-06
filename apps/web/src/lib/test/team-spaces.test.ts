// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { teamSpacePredicate } from "../team-spaces";

describe("teamSpacePredicate", () => {
  it("excludes every listed personal space and counts an unresolved one as a team space", () => {
    const isTeamSpace = teamSpacePredicate([
      { id: "spc_team", personal: false },
      { id: "spc_mine", personal: true },
      { id: "spc_orphan", personal: true },
    ]);
    expect(["spc_team", "spc_mine", "spc_orphan", "spc_unlisted"].map(isTeamSpace)).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(teamSpacePredicate(undefined)("spc_any")).toBe(true);
  });
});
