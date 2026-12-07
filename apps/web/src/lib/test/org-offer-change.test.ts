// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { LibraryPlacement, OrgOffer } from "../../hooks/use-library.ts";
import {
  NO_OFFER,
  explicitSpaceIds,
  placedTeamSpaceIds,
  reachesEveryTeamSpace,
  teamSpacePredicate,
  widenOffer,
} from "../org-offer-change.ts";

const PERSONAL_ONLY: OrgOffer = { all_personal_spaces: true, all_team_spaces: false };
const TEAMS: OrgOffer = { all_personal_spaces: false, all_team_spaces: true };
const EVERYONE: OrgOffer = { all_personal_spaces: true, all_team_spaces: true };
const OFFERS = [NO_OFFER, PERSONAL_ONLY, TEAMS, EVERYONE];

describe("widenOffer", () => {
  it("offers a package not offered yet as the agent is, else keeps every space reached, axis by axis", () => {
    expect(widenOffer(null, PERSONAL_ONLY)).toEqual(PERSONAL_ONLY);
    expect(widenOffer(TEAMS, PERSONAL_ONLY)).toEqual(EVERYONE);
    expect(widenOffer(EVERYONE, PERSONAL_ONLY)).toEqual(EVERYONE);
    expect(widenOffer(PERSONAL_ONLY, TEAMS)).toEqual(EVERYONE);
  });

  it("never narrows the integration or the agent, on either axis", () => {
    const within = (a: OrgOffer, b: OrgOffer) =>
      (!a.all_personal_spaces || b.all_personal_spaces) &&
      (!a.all_team_spaces || b.all_team_spaces);
    for (const own of OFFERS) {
      for (const agent of OFFERS) {
        const widened = widenOffer(own, agent);
        expect(within(own, widened) && within(agent, widened)).toBe(true);
      }
    }
  });
});

describe("explicitSpaceIds", () => {
  it("lists, sorted, the spaces a package is placed in one by one, not the home nor an offer's", () => {
    expect(
      explicitSpaceIds([
        { space_id: "spc_home", via: "home", state: "active", shared_by: null },
        { space_id: "spc_b", via: "shared", state: "inactive", shared_by: null },
        { space_id: "spc_offer", via: "organization", state: "active", shared_by: null },
        { space_id: "spc_a", via: "shared", state: "active", shared_by: null },
      ]),
    ).toEqual(["spc_a", "spc_b"]);
  });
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
    expect(reachesEveryTeamSpace({ org_offer: TEAMS, active_by_default: false })).toBe(true);
    expect(reachesEveryTeamSpace({ org_offer: PERSONAL_ONLY, active_by_default: true })).toBe(
      false,
    );
    expect(reachesEveryTeamSpace({ org_offer: null, active_by_default: true })).toBe(true);
    expect(reachesEveryTeamSpace({ org_offer: null, active_by_default: false })).toBe(false);
  });
});
