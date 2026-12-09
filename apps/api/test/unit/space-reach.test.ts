// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  assertAccessSpaceIds,
  keepUnnameable,
  normalizeAccess,
  reachAccessFromBody,
  reachDiff,
  reachesByAxis,
  sameAccess,
  type ReachSpace,
} from "../../src/services/space-reach.ts";

const team: ReachSpace = { id: "spc_team", kind: "team" };
const otherTeam: ReachSpace = { id: "spc_team2", kind: "team" };
const personal: ReachSpace = { id: "spc_personal", kind: "personal" };
const all = [team, otherTeam, personal];

describe("reachesByAxis", () => {
  it("reads the team axis on team spaces only; a personal space is derived, not reached by an axis", () => {
    const rows = [{ ownerUserId: null }, { ownerUserId: "usr_1" }];
    expect(rows.map((row) => reachesByAxis({ allTeamSpaces: true }, row))).toEqual([true, false]);
    expect(rows.map((row) => reachesByAxis({ allTeamSpaces: false }, row))).toEqual([false, false]);
  });
});

describe("reachAccessFromBody", () => {
  it("sorts the chosen spaces", () => {
    expect(reachAccessFromBody({ all_team_spaces: false, space_ids: ["spc_b", "spc_a"] })).toEqual({
      allTeamSpaces: false,
      spaceIds: ["spc_a", "spc_b"],
    });
  });
});

describe("normalizeAccess", () => {
  it("keeps each chosen space once, sorted, for the stored lists a setter merges", () => {
    expect(
      normalizeAccess({ allTeamSpaces: false, spaceIds: ["spc_b", "spc_a", "spc_b"] }),
    ).toEqual({ allTeamSpaces: false, spaceIds: ["spc_a", "spc_b"] });
  });
});

describe("keepUnnameable", () => {
  const canName = (id: string) => id !== "spc_hidden";

  it("keeps the stored spaces the caller cannot name beside the requested ones", () => {
    expect(
      keepUnnameable(
        ["spc_hidden", "spc_seen"],
        { allTeamSpaces: false, spaceIds: ["spc_new"] },
        canName,
      ),
    ).toEqual({ allTeamSpaces: false, spaceIds: ["spc_hidden", "spc_new"] });
  });

  it("clears every chosen space, unnameable ones included, when the team axis is on", () => {
    expect(
      keepUnnameable(["spc_hidden", "spc_seen"], { allTeamSpaces: true, spaceIds: [] }, canName),
    ).toEqual({ allTeamSpaces: true, spaceIds: [] });
  });
});

describe("sameAccess", () => {
  it("compares the team axis and the chosen spaces", () => {
    const a = { allTeamSpaces: false, spaceIds: ["spc_a"] };
    expect(sameAccess(a, { ...a })).toBe(true);
    expect(sameAccess(a, { ...a, allTeamSpaces: true })).toBe(false);
    expect(sameAccess(a, { ...a, spaceIds: [] })).toBe(false);
  });
});

describe("reachDiff", () => {
  const access = (allTeamSpaces: boolean, spaceIds: string[] = []) => ({ allTeamSpaces, spaceIds });

  it("turning the team axis on enters every team space not already chosen", () => {
    expect(reachDiff(access(false, [team.id]), access(true), all)).toEqual({
      left: [],
      entered: [otherTeam.id],
    });
  });

  it("turning the team axis off leaves every team space the new list does not name", () => {
    expect(reachDiff(access(true), access(false, [otherTeam.id]), all)).toEqual({
      left: [team.id],
      entered: [],
    });
  });

  it("never names a personal space: those are derived, not listed", () => {
    const diff = reachDiff(access(false), access(true), all);
    expect([...diff.entered, ...diff.left]).not.toContain(personal.id);
  });
});

describe("assertAccessSpaceIds", () => {
  const check = (spaceIds: string[], canName = (id: string) => id !== "spc_hidden") =>
    assertAccessSpaceIds(spaceIds, {
      spaces: [...all, { id: "spc_hidden", kind: "team" }],
      homeSpaceId: team.id,
      canName,
    });

  it("accepts a team space the caller names, the home excepted", () => {
    expect(() => check([otherTeam.id])).not.toThrow();
  });

  it("answers 404 for a space unknown to the organization or one the caller cannot name", () => {
    for (const id of ["spc_unknown", "spc_hidden"]) {
      expect(() => check([id])).toThrow(expect.objectContaining({ status: 404 }));
    }
    // A stored space the caller cannot name is not asked to be seen again.
    expect(() =>
      assertAccessSpaceIds(["spc_hidden"], {
        spaces: [{ id: "spc_hidden", kind: "team" }],
        homeSpaceId: null,
        canName: () => false,
        stored: ["spc_hidden"],
      }),
    ).not.toThrow();
  });

  it("answers 400 validation_failed with one space_ids[i] problem per personal space or home", () => {
    let thrown: unknown;
    try {
      check([otherTeam.id, personal.id, team.id]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      status: 400,
      code: "validation_failed",
      fieldErrors: [
        { field: "space_ids[1]", code: "personal_space" },
        { field: "space_ids[2]", code: "home_space" },
      ],
    });
  });

  it("answers 404 before 400: an unnameable space hides what else the body says", () => {
    expect(() => check([personal.id, "spc_hidden"])).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });
});
