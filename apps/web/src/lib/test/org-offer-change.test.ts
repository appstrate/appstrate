// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { LibraryPlacement, OrgOffer } from "../../hooks/use-library.ts";
import {
  NO_OFFER,
  offerNarrows,
  offerToWrite,
  placedTeamSpaceIds,
  placedTeamSpaces,
  reachesEveryTeamSpace,
  teamSpacePredicate,
  widenOffer,
} from "../org-offer-change.ts";

const ADMINS: OrgOffer = { personal_spaces: "admins", all_team_spaces: false };
const TEAMS: OrgOffer = { personal_spaces: "none", all_team_spaces: true };
const EVERYONE: OrgOffer = { personal_spaces: "all", all_team_spaces: true };
const MEMBERS: OrgOffer = { personal_spaces: "all", all_team_spaces: false };
const ADMINS_TEAMS: OrgOffer = { personal_spaces: "admins", all_team_spaces: true };
const OFFERS = [NO_OFFER, ADMINS, TEAMS, EVERYONE];
const NOTHING = { personal: false, teams: false };

describe("offerToWrite", () => {
  it("sends an offer reaching something as is, and withdraws one reaching nothing", () => {
    expect([offerToWrite(ADMINS), offerToWrite(TEAMS), offerToWrite(NO_OFFER)]).toEqual([
      ADMINS,
      TEAMS,
      null,
    ]);
  });
});

describe("widenOffer", () => {
  it("offers a package not offered yet as the agent is, else keeps every space reached, axis by axis", () => {
    expect(widenOffer(null, ADMINS)).toEqual(ADMINS);
    expect(widenOffer(TEAMS, MEMBERS)).toEqual(EVERYONE);
    expect(widenOffer(EVERYONE, ADMINS)).toEqual(EVERYONE);
    expect(widenOffer(ADMINS, TEAMS)).toEqual(ADMINS_TEAMS);
  });

  it("never narrows the integration or the agent, on either axis", () => {
    for (const own of OFFERS) {
      for (const agent of OFFERS) {
        const widened = widenOffer(own, agent);
        expect(offerNarrows(own, widened)).toEqual(NOTHING);
        expect(offerNarrows(agent, widened)).toEqual(NOTHING);
      }
    }
  });
});

describe("offerNarrows", () => {
  const PERSONAL = { personal: true, teams: false };
  const TEAM = { personal: false, teams: true };

  it("narrows the personal axis toward nobody, the team axis when every team space is dropped", () => {
    expect(offerNarrows(EVERYONE, { ...EVERYONE, personal_spaces: "admins" })).toEqual(PERSONAL);
    expect(offerNarrows(ADMINS, NO_OFFER)).toEqual(PERSONAL);
    expect(offerNarrows(TEAMS, NO_OFFER)).toEqual(TEAM);
    expect(offerNarrows(EVERYONE, ADMINS)).toEqual({ personal: true, teams: true });
    expect(offerNarrows(ADMINS, EVERYONE)).toEqual(NOTHING);
    expect(offerNarrows(NO_OFFER, TEAMS)).toEqual(NOTHING);
  });

  it("narrows nothing when nothing changes", () => {
    for (const offer of OFFERS) expect(offerNarrows(offer, offer)).toEqual(NOTHING);
  });
});

describe("placedTeamSpaces, teamSpacePredicate", () => {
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
    expect(placedTeamSpaces(placements, isTeamSpace)).toBe(2);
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
    expect(reachesEveryTeamSpace({ org_offer: ADMINS, active_by_default: true })).toBe(false);
    expect(reachesEveryTeamSpace({ org_offer: null, active_by_default: true })).toBe(true);
    expect(reachesEveryTeamSpace({ org_offer: null, active_by_default: false })).toBe(false);
  });
});
