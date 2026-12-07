// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { LibraryPlacement } from "../../hooks/use-library.ts";
import {
  placedTeamSpaceIds,
  reachesEveryTeamSpace,
  teamSpacePredicate,
} from "../org-offer-change.ts";

const access = (all_personal_spaces: boolean, all_team_spaces: boolean) => ({
  all_personal_spaces,
  all_team_spaces,
  space_ids: [],
});

describe("placedTeamSpaceIds, teamSpacePredicate", () => {
  const place = (id: string, via: LibraryPlacement["via"], state: LibraryPlacement["state"]) =>
    ({ space_id: id, via, state, shared_by: null }) satisfies LibraryPlacement;

  it("counts the placements, on or off, the offer's included, and not the home, an absent one or a personal space", () => {
    const placements = [
      place("spc_home", "home", "active"),
      place("spc_shared", "shared", "inactive"),
      place("spc_offer", "organization", "active"),
      place("spc_me", "home", "active"),
      place("spc_system", "system", "none"),
      place("spc_personal", "shared", "active"),
    ];
    const isTeamSpace = (spaceId: string) => spaceId !== "spc_personal";
    expect(placedTeamSpaceIds(placements, isTeamSpace)).toEqual(["spc_shared", "spc_offer"]);
  });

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

describe("reachesEveryTeamSpace", () => {
  it("follows the offer, else the deployment default", () => {
    const reaches = (offer: ReturnType<typeof access>, active_by_default: boolean) =>
      reachesEveryTeamSpace({ access: offer, active_by_default });
    expect(reaches(access(false, true), false)).toBe(true);
    expect(reaches(access(true, false), true)).toBe(false);
    expect(reaches(access(false, false), true)).toBe(true);
    expect(reaches(access(false, false), false)).toBe(false);
  });
});
