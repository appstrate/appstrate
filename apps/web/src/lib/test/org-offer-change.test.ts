// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { OrgOffer } from "../../hooks/use-library.ts";
import {
  initialAudience,
  NO_OFFER,
  offerNarrows,
  offerToWrite,
  placedTeamSpaces,
  sameOffer,
  widenOffer,
} from "../org-offer-change.ts";

const ADMINS: OrgOffer = { personal_spaces: "admins", all_team_spaces: false };
const TEAMS: OrgOffer = { personal_spaces: "none", all_team_spaces: true };
const EVERYONE: OrgOffer = { personal_spaces: "all", all_team_spaces: true };

describe("offerToWrite", () => {
  it("sends an offer reaching something as is, and withdraws one reaching nothing", () => {
    expect(offerToWrite(ADMINS)).toEqual(ADMINS);
    expect(offerToWrite(TEAMS)).toEqual(TEAMS);
    expect(offerToWrite({ personal_spaces: "none", all_team_spaces: false })).toBeNull();
  });

  it("compares offers by both axes", () => {
    expect(sameOffer(EVERYONE, { personal_spaces: "all", all_team_spaces: true })).toBe(true);
    expect(sameOffer(EVERYONE, { ...EVERYONE, all_team_spaces: false })).toBe(false);
    expect(sameOffer(EVERYONE, { ...EVERYONE, personal_spaces: "admins" })).toBe(false);
  });
});

describe("widenOffer", () => {
  it("offers a package not offered yet exactly as the agent is", () => {
    expect(widenOffer(null, ADMINS)).toEqual(ADMINS);
  });

  it("keeps every space the integration already reaches, axis by axis", () => {
    // Every team space, no personal one, widened by an agent reaching every member only.
    expect(widenOffer(TEAMS, { personal_spaces: "all", all_team_spaces: false })).toEqual(EVERYONE);
    expect(widenOffer(EVERYONE, ADMINS)).toEqual(EVERYONE);
    expect(widenOffer(ADMINS, TEAMS)).toEqual({ personal_spaces: "admins", all_team_spaces: true });
  });

  it("never narrows the integration on either axis", () => {
    const offers = [NO_OFFER, ADMINS, TEAMS, EVERYONE];
    for (const own of offers) {
      for (const agent of offers) {
        const widened = widenOffer(own, agent);
        expect(offerNarrows(own, widened)).toEqual({ personal: false, teams: false });
        expect(offerNarrows(agent, widened)).toEqual({ personal: false, teams: false });
      }
    }
  });
});

describe("offerNarrows", () => {
  it("narrows the personal axis toward nobody, whatever the team axis does", () => {
    expect(offerNarrows(EVERYONE, { ...EVERYONE, personal_spaces: "admins" })).toEqual({
      personal: true,
      teams: false,
    });
    expect(offerNarrows(ADMINS, NO_OFFER)).toEqual({ personal: true, teams: false });
    expect(offerNarrows(ADMINS, EVERYONE)).toEqual({ personal: false, teams: false });
  });

  it("narrows the team axis when every team space is no longer reached", () => {
    expect(offerNarrows(TEAMS, NO_OFFER)).toEqual({ personal: false, teams: true });
    expect(offerNarrows(EVERYONE, ADMINS)).toEqual({ personal: true, teams: true });
    expect(offerNarrows(NO_OFFER, TEAMS)).toEqual({ personal: false, teams: false });
  });

  it("narrows nothing when nothing changes", () => {
    for (const offer of [NO_OFFER, ADMINS, TEAMS, EVERYONE]) {
      expect(offerNarrows(offer, offer)).toEqual({ personal: false, teams: false });
    }
  });
});

describe("initialAudience", () => {
  it("opens on the standing offer, none when there is none", () => {
    expect(initialAudience(EVERYONE, undefined)).toEqual(EVERYONE);
    expect(initialAudience(null, undefined)).toEqual(NO_OFFER);
  });

  it("reaches the administrators when activated from a personal space only an offer reaches", () => {
    expect(initialAudience(null, { offerOnly: true })).toEqual(ADMINS);
    expect(initialAudience(TEAMS, { offerOnly: true })).toEqual({
      personal_spaces: "admins",
      all_team_spaces: true,
    });
    // Already reached: nothing to widen.
    expect(initialAudience(EVERYONE, { offerOnly: true })).toEqual(EVERYONE);
  });

  it("leaves the offer as it stands when activated from a team space: the space is ticked instead", () => {
    expect(initialAudience(null, { offerOnly: false })).toEqual(NO_OFFER);
    expect(initialAudience(ADMINS, { offerOnly: false })).toEqual(ADMINS);
  });
});

describe("placedTeamSpaces", () => {
  it("counts the home and the placements, on or off, outside the offer and the personal spaces", () => {
    expect(
      placedTeamSpaces(
        [
          { space_id: "spc_home", via: "home", state: "active", shared_by: null },
          { space_id: "spc_shared", via: "shared", state: "inactive", shared_by: null },
          { space_id: "spc_offer", via: "organization", state: "active", shared_by: null },
          { space_id: "spc_me", via: "home", state: "active", shared_by: null },
          { space_id: "spc_system", via: "system", state: "none", shared_by: null },
        ],
        new Set(["spc_me"]),
      ),
    ).toBe(2);
  });
});
