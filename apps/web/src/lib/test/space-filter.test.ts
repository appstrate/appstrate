// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { inSpaces, nextSpaceParam, resolveSpaceFilter, withSpaceChoice } from "../space-filter.ts";

const team = { id: "spc_team", personal: false };
const team2 = { id: "spc_team2", personal: false };
const mine = { id: "spc_me", personal: true };

describe("resolveSpaceFilter", () => {
  it("shows every space when the parameter is absent, the personal one included", () => {
    expect(resolveSpaceFilter(null, [team, mine, team2])).toEqual({
      offered: true,
      preset: true,
      ticked: [],
      spaceIds: undefined,
      runs: {},
    });
  });

  it("narrows to the team spaces on `team`, the run list by kind", () => {
    expect(resolveSpaceFilter("team", [team, mine, team2])).toEqual({
      offered: true,
      preset: true,
      ticked: ["team"],
      spaceIds: ["spc_team", "spc_team2"],
      runs: { spaceKind: "team" },
    });
  });

  it("narrows to exactly the picked spaces, the run list by id", () => {
    expect(resolveSpaceFilter("spc_me,spc_team2", [team, mine, team2])).toEqual({
      offered: true,
      preset: true,
      ticked: ["spc_me", "spc_team2"],
      spaceIds: ["spc_me", "spc_team2"],
      runs: { spaceIds: ["spc_me", "spc_team2"] },
    });
  });

  it("drops ids of spaces that do not admit the list, and repeated ones", () => {
    const state = resolveSpaceFilter("spc_gone,spc_me,spc_me,garbage", [team, mine]);
    expect(state.spaceIds).toEqual(["spc_me"]);
  });

  it("reads a pick left empty, or any garbage, as absent: a URL is user input", () => {
    for (const raw of ["spc_gone", "everything", "", ","]) {
      const state = resolveSpaceFilter(raw, [team, mine]);
      expect(state.ticked, raw).toEqual([]);
      expect(state.spaceIds, raw).toBeUndefined();
      expect(state.runs, raw).toEqual({});
    }
  });

  it("has no preset unless both kinds of space admit the list: `team` narrows nothing", () => {
    for (const spaces of [
      [team, team2],
      [mine, { id: "spc_me2", personal: true }],
    ]) {
      expect(resolveSpaceFilter("team", spaces)).toEqual({
        offered: true,
        preset: false,
        ticked: [],
        spaceIds: undefined,
        runs: {},
      });
    }
    expect(resolveSpaceFilter("spc_team2", [team, team2]).spaceIds).toEqual(["spc_team2"]);
  });

  it("offers nothing with fewer than two spaces", () => {
    const nothing = { offered: false, ticked: [], spaceIds: undefined, runs: {} };
    expect(resolveSpaceFilter(null, [mine])).toMatchObject(nothing);
    expect(resolveSpaceFilter("spc_me", [mine])).toMatchObject(nothing);
    expect(resolveSpaceFilter(null, [])).toMatchObject(nothing);
  });
});

describe("nextSpaceParam", () => {
  it("ticking the preset writes it, over any space ticked before", () => {
    expect(nextSpaceParam(["team"])).toBe("team");
    expect(nextSpaceParam(["spc_a", "team"])).toBe("team");
  });

  it("ticking spaces picks them", () => {
    expect(nextSpaceParam(["spc_a"])).toBe("spc_a");
    expect(nextSpaceParam(["spc_a", "spc_b"])).toBe("spc_a,spc_b");
  });

  it("unticking down to nothing goes back to every space: the parameter is removed", () => {
    expect(nextSpaceParam([])).toBeNull();
  });
});

describe("inSpaces", () => {
  it("keeps every row when not narrowing", () => {
    expect(inSpaces(["spc_me"], undefined)).toBe(true);
    expect(inSpaces(undefined, undefined)).toBe(true);
  });

  it("keeps a row of a listed space and drops a personal-only one", () => {
    expect(inSpaces(["spc_team"], ["spc_team"])).toBe(true);
    expect(inSpaces(["spc_me"], ["spc_team"])).toBe(false);
  });

  it("keeps a row present in a personal AND a team space", () => {
    expect(inSpaces(["spc_me", "spc_team"], ["spc_team"])).toBe(true);
  });

  it("drops a row with no space when narrowing", () => {
    expect(inSpaces(undefined, ["spc_team"])).toBe(false);
    expect(inSpaces([], ["spc_team"])).toBe(false);
  });
});

describe("withSpaceChoice", () => {
  it("writes the value, keeping the other parameters", () => {
    const next = withSpaceChoice(new URLSearchParams("status=failed&q=x"), "spc_a,spc_b");
    expect(next.get("space")).toBe("spc_a,spc_b");
    expect(next.get("status")).toBe("failed");
    expect(next.get("q")).toBe("x");
  });

  it("removes the parameter on null, keeping the other parameters", () => {
    const next = withSpaceChoice(new URLSearchParams("space=team&kind=inline"), null);
    expect(next.has("space")).toBe(false);
    expect(next.get("kind")).toBe("inline");
  });

  it("does not mutate the URL it was given", () => {
    const prev = new URLSearchParams("a=1");
    withSpaceChoice(prev, "team");
    expect(prev.has("space")).toBe(false);
  });
});
