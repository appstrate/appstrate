// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  chosenWhenTeamAxisOff,
  sameAccess,
  sameAxes,
  sameIds,
  type ReachAccess,
  type ReachAxes,
  type SubjectAccess,
} from "../reach-axes.ts";

const axes = (over: Partial<ReachAxes> = {}): ReachAxes => ({
  all_personal_spaces: false,
  all_team_spaces: false,
  ...over,
});

describe("sameAxes", () => {
  it("compares both axes", () => {
    expect(sameAxes(axes({ all_personal_spaces: true }), axes({ all_personal_spaces: true }))).toBe(
      true,
    );
    expect(sameAxes(axes(), axes({ all_team_spaces: true }))).toBe(false);
    expect(sameAxes(axes(), axes({ all_personal_spaces: true }))).toBe(false);
  });
});

describe("sameIds", () => {
  it("compares the ids in order", () => {
    expect(sameIds([], [])).toBe(true);
    expect(sameIds(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameIds(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameIds(["a"], ["a", "b"])).toBe(false);
  });
});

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
