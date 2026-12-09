// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  accessAfterAxis,
  accessAfterMode,
  reachMode,
  accessAfterToggle,
  chosenSpaceRow,
  chosenWhenTeamAxisOff,
  sameAccess,
  type ReachAccess,
  type SubjectAccess,
  type TeamReachAccess,
} from "../reach-axes.ts";

describe("sameAccess", () => {
  const access = (over: Partial<ReachAccess> = {}): ReachAccess => ({
    all_personal_spaces: false,
    all_team_spaces: false,
    space_ids: [],
    ...over,
  });

  it("compares both axes and the chosen spaces", () => {
    expect(sameAccess(access(), access())).toBe(true);
    expect(sameAccess(access({ space_ids: ["a"] }), access({ space_ids: ["a"] }))).toBe(true);
    expect(sameAccess(access(), access({ all_personal_spaces: true }))).toBe(false);
    expect(sameAccess(access(), access({ all_team_spaces: true }))).toBe(false);
    expect(sameAccess(access({ space_ids: ["a"] }), access({ space_ids: ["b"] }))).toBe(false);
    expect(sameAccess(access({ space_ids: ["a"] }), access())).toBe(false);
  });

  it("compares the chosen spaces as sets, whatever order they were ticked in", () => {
    const ab = access({ space_ids: ["a", "b"] });
    expect(sameAccess(ab, access({ space_ids: ["a", "b"] }))).toBe(true);
    expect(sameAccess(ab, access({ space_ids: ["b", "a"] }))).toBe(true);
    expect(sameAccess(access({ space_ids: ["a"] }), ab)).toBe(false);
  });

  it("reads an absent personal axis as off", () => {
    const connection: SubjectAccess = { all_team_spaces: false, space_ids: [] };
    expect(sameAccess(connection, access())).toBe(true);
    expect(sameAccess(connection, access({ all_personal_spaces: true }))).toBe(false);
  });
});

describe("chosenWhenTeamAxisOff", () => {
  it("keeps every team space reached chosen, once each", () => {
    expect(chosenWhenTeamAxisOff(["spc_2"], ["spc_1", "spc_2", "spc_3"]).sort()).toEqual([
      "spc_1",
      "spc_2",
      "spc_3",
    ]);
    expect(chosenWhenTeamAxisOff([], [])).toEqual([]);
  });

  it("lists the chosen first", () => {
    expect(chosenWhenTeamAxisOff(["b"], ["a", "b"])).toEqual(["b", "a"]);
  });
});

describe("accessAfterAxis", () => {
  const TEAMS = ["spc_1", "spc_2", "spc_3"];
  const client = (over: Partial<ReachAccess> = {}): ReachAccess => ({
    all_personal_spaces: true,
    all_team_spaces: false,
    space_ids: [],
    ...over,
  });

  it("empties the chosen list when the axis goes on, keeping the personal axis", () => {
    const draft = client({ space_ids: ["spc_2"] });
    expect(accessAfterAxis(draft, draft, true, TEAMS)).toEqual(
      client({ all_team_spaces: true, space_ids: [] }),
    );
  });

  it("chooses every team space the stored axis reached when it goes off", () => {
    const stored = client({ all_team_spaces: true });
    expect(accessAfterAxis(stored, stored, false, TEAMS)).toEqual(client({ space_ids: TEAMS }));
  });

  it("returns to the stored list, not the draft, when an axis turned on in the draft goes off", () => {
    const stored = client({ space_ids: ["spc_2"] });
    const draft = accessAfterAxis(client({ space_ids: ["spc_1"] }), stored, true, TEAMS);
    expect(accessAfterAxis(draft, stored, false, TEAMS)).toEqual(stored);
  });

  it("keeps a connection's shape: no personal axis appears", () => {
    const stored: SubjectAccess = { all_team_spaces: true, space_ids: [] };
    expect(accessAfterAxis(stored, stored, false, ["spc_1"])).toEqual({
      all_team_spaces: false,
      space_ids: ["spc_1"],
    });
  });
});

describe("accessAfterToggle", () => {
  it("adds a ticked space last and drops an unticked one, the axes untouched", () => {
    const draft: ReachAccess = {
      all_personal_spaces: true,
      all_team_spaces: false,
      space_ids: ["a", "b"],
    };
    expect(accessAfterToggle(draft, "c", true)).toEqual({ ...draft, space_ids: ["a", "b", "c"] });
    expect(accessAfterToggle(draft, "a", false)).toEqual({ ...draft, space_ids: ["b"] });
    expect(accessAfterToggle(draft, "a", true)).toEqual({ ...draft, space_ids: ["b", "a"] });
  });

  // The server answers 400 to a team axis beside chosen spaces.
  it("chooses no space while the team axis covers them all", () => {
    const draft: SubjectAccess = { all_team_spaces: true, space_ids: [] };
    expect(accessAfterToggle(draft, "c", true)).toEqual(draft);
    expect(accessAfterToggle(draft, "c", false)).toEqual(draft);
  });
});

describe("chosenSpaceRow", () => {
  it("ticks a chosen space, editable, and every space, locked, under the team axis", () => {
    const chosen: SubjectAccess = { all_team_spaces: false, space_ids: ["a"] };
    expect(chosenSpaceRow(chosen, "a")).toEqual({ checked: true, disabled: false });
    expect(chosenSpaceRow(chosen, "b")).toEqual({ checked: false, disabled: false });
    const all: SubjectAccess = { all_team_spaces: true, space_ids: [] };
    expect(chosenSpaceRow(all, "b")).toEqual({ checked: true, disabled: true });
  });
});

describe("reachMode / accessAfterMode", () => {
  const OWN: TeamReachAccess = { all_team_spaces: false, space_ids: [] };
  const AXIS: TeamReachAccess = { all_team_spaces: true, space_ids: [] };
  const CHOSEN: TeamReachAccess = { all_team_spaces: false, space_ids: ["spc_a"] };
  const TEAMS = ["spc_a", "spc_b"];

  it("reads the axis, else the chosen spaces, else none beyond its own", () => {
    expect(reachMode(AXIS)).toBe("all");
    expect(reachMode(CHOSEN)).toBe("chosen");
    expect(reachMode(OWN)).toBe("own");
  });

  it("its own reach drops the axis and every chosen space", () => {
    expect(accessAfterMode(CHOSEN, CHOSEN, "own", TEAMS)).toEqual(OWN);
    expect(accessAfterMode(AXIS, AXIS, "own", TEAMS)).toEqual(OWN);
  });

  it("« Toute l'organisation » is the axis, nothing chosen", () => {
    expect(accessAfterMode(CHOSEN, CHOSEN, "all", TEAMS)).toEqual(AXIS);
  });

  it("« Espaces choisis » leaves the axis for what is stored, and changes nothing from its own", () => {
    expect(accessAfterMode(AXIS, AXIS, "chosen", TEAMS)).toEqual({
      all_team_spaces: false,
      space_ids: TEAMS,
    });
    expect(accessAfterMode(AXIS, CHOSEN, "chosen", TEAMS)).toEqual(CHOSEN);
    expect(accessAfterMode(OWN, CHOSEN, "chosen", TEAMS)).toEqual(OWN);
  });
});
