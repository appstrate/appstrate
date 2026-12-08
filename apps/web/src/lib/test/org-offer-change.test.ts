// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { teamReach, teamSpacePredicate } from "../org-offer-change.ts";
import { libraryItem } from "../../test/library-item.ts";

const access = (all_personal_spaces: boolean, all_team_spaces: boolean) => ({
  all_personal_spaces,
  all_team_spaces,
  space_ids: [],
});

describe("teamSpacePredicate", () => {
  it("excludes every listed personal space and counts an unresolved one as a team space", () => {
    const isTeamSpace = teamSpacePredicate([
      { id: "spc_team", personal: false },
      { id: "spc_mine", personal: true },
      { id: "spc_orphan", personal: true },
    ]);
    const ids = ["spc_team", "spc_mine", "spc_orphan", "spc_unlisted"];
    expect(ids.map(isTeamSpace)).toEqual([true, false, false, true]);
    expect(teamSpacePredicate(undefined)("spc_any")).toBe(true);
  });
});

describe("teamReach", () => {
  it("counts the team spaces the access chooses, every one under the axis", () => {
    expect(teamReach({ access: access(true, true), active_by_default: false })).toBe("all");
    const chosen = { ...access(true, false), space_ids: ["spc_b", "spc_c"] };
    expect(teamReach({ access: chosen, active_by_default: false })).toBe(2);
  });

  it("reaches every team space by the offer, else by the deployment default", () => {
    const reach = (offer: ReturnType<typeof access>, active_by_default: boolean) =>
      teamReach({ access: offer, active_by_default });
    expect(reach(access(false, true), false)).toBe("all");
    expect(reach(access(true, false), true)).toBe(0);
    expect(reach(access(false, false), true)).toBe("all");
    expect(reach(access(false, false), false)).toBe(0);
  });

  // The library names no space in a system package's access, whatever it is switched on in.
  it("gives a system package switched on in team spaces, offered to the personal ones, no team count", () => {
    const system = libraryItem({
      source: "system",
      home_space_id: null,
      access: access(true, false),
      placements: [
        { space_id: "spc_b", via: "system", state: "active", shared_by: null },
        { space_id: "spc_c", via: "system", state: "active", shared_by: null },
        { space_id: "spc_d", via: "system", state: "inactive", shared_by: null },
      ],
    });
    // Counting its placements, active or all, would answer 2 or 3.
    expect(teamReach(system)).toBe(0);
  });
});
