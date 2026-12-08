// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { narrows, reachNarrowing } from "../reach-narrowing.ts";
import type { SubjectAccess } from "../reach-axes.ts";

const TEAMS = ["a", "b", "c"];
const state = (over: Partial<SubjectAccess> = {}): SubjectAccess => ({
  all_personal_spaces: false,
  all_team_spaces: false,
  space_ids: [],
  ...over,
});

describe("reachNarrowing", () => {
  it("names the team spaces that stop being reached, and the personal axis going off", () => {
    expect(
      reachNarrowing(
        state({ all_personal_spaces: true, space_ids: ["a", "b"] }),
        state({ space_ids: ["a"] }),
        TEAMS,
      ),
    ).toEqual({ teamSpaceIds: ["b"], personal: true });
  });

  it("counts every team space when the team axis goes off with nothing chosen", () => {
    expect(reachNarrowing(state({ all_team_spaces: true }), state(), TEAMS)).toEqual({
      teamSpaceIds: TEAMS,
      personal: false,
    });
  });

  it("counts none when the team axis goes off with every held space chosen", () => {
    expect(
      reachNarrowing(state({ all_team_spaces: true }), state({ space_ids: TEAMS }), TEAMS),
    ).toEqual({ teamSpaceIds: [], personal: false });
  });

  it("a chosen space the team axis still covers stays reached", () => {
    expect(
      reachNarrowing(state({ space_ids: ["a"] }), state({ all_team_spaces: true }), TEAMS),
    ).toEqual({ teamSpaceIds: [], personal: false });
  });

  it("is empty for a wider or unchanged access, and a subject without a personal axis never narrows it", () => {
    const wide = state({ all_personal_spaces: true, all_team_spaces: true });
    expect(narrows(reachNarrowing(state(), wide, TEAMS))).toBe(false);
    expect(narrows(reachNarrowing(wide, wide, TEAMS))).toBe(false);
    const connection = { all_team_spaces: false, space_ids: ["a"] };
    expect(reachNarrowing(connection, { ...connection, space_ids: [] }, TEAMS)).toEqual({
      teamSpaceIds: ["a"],
      personal: false,
    });
  });
});
