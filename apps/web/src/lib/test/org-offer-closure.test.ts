// SPDX-License-Identifier: Apache-2.0

/**
 * The dialog an offered agent raises: the integrations its warnings name, shown by the library's
 * display name, with their own offer, when the caller sees the package.
 */

import { describe, it, expect } from "bun:test";
import {
  closureAccess,
  offerClosureEntries,
  type OfferClosureEntry,
} from "../org-offer-closure.ts";
import type { ReachAxes } from "../reach-axes.ts";

describe("offerClosureEntries", () => {
  it("reads the integration id from the warning's field and keeps the required flag", () => {
    const entries = offerClosureEntries(
      [
        { field: "integrations.@acme/slack", required: true },
        { field: "integrations.@acme/gmail", required: false },
      ],
      [
        {
          id: "@acme/slack",
          name: "Slack",
          access: { all_personal_spaces: false, all_team_spaces: false, space_ids: ["spc_x"] },
        },
      ],
    );
    expect(entries).toEqual([
      {
        id: "@acme/slack",
        name: "Slack",
        required: true,
        access: { all_personal_spaces: false, all_team_spaces: false, space_ids: ["spc_x"] },
      },
      {
        id: "@acme/gmail",
        name: "@acme/gmail",
        required: false,
        access: { all_personal_spaces: false, all_team_spaces: false, space_ids: [] },
      },
    ]);
  });
});

describe("closureAccess", () => {
  const entry = (axes: ReachAxes, space_ids = ["spc_x"]): OfferClosureEntry => ({
    id: "@acme/slack",
    name: "Slack",
    required: true,
    access: { ...axes, space_ids },
  });
  const NONE = { all_personal_spaces: false, all_team_spaces: false };
  const PERSONAL = { all_personal_spaces: true, all_team_spaces: false };
  const TEAMS = { all_personal_spaces: false, all_team_spaces: true };
  const EVERYONE = { all_personal_spaces: true, all_team_spaces: true };
  const AXES = [NONE, PERSONAL, TEAMS, EVERYONE];

  it("widens the integration's offer to the agent's, keeping its spaces chosen one by one", () => {
    expect(closureAccess(entry(NONE), PERSONAL)).toEqual({ ...PERSONAL, space_ids: ["spc_x"] });
    expect(closureAccess(entry(TEAMS, []), PERSONAL)).toEqual({ ...EVERYONE, space_ids: [] });
  });

  it("never narrows the integration or the agent, on either axis", () => {
    const within = (a: ReachAxes, b: ReachAxes) =>
      (!a.all_personal_spaces || b.all_personal_spaces) &&
      (!a.all_team_spaces || b.all_team_spaces);
    for (const own of AXES) {
      for (const agent of AXES) {
        const widened = closureAccess(entry(own), agent);
        expect(within(own, widened) && within(agent, widened)).toBe(true);
      }
    }
  });

  // The server answers 400 to a team axis beside chosen spaces.
  it("chooses no space whenever the team axis is on, from either side", () => {
    for (const own of AXES) {
      for (const agent of AXES) {
        const body = closureAccess(entry(own), agent);
        if (body.all_team_spaces) expect(body.space_ids).toEqual([]);
        else expect(body.space_ids).toEqual(["spc_x"]);
      }
    }
  });
});
