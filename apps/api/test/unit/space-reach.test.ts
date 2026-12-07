// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { reachesKind, reachesSpace, type ReachSpace } from "../../src/services/space-reach.ts";

const team: ReachSpace = { id: "spc_team", kind: "team" };
const personal: ReachSpace = { id: "spc_personal", kind: "personal" };
const otherPersonal: ReachSpace = { id: "spc_other", kind: "personal" };

describe("reachesKind", () => {
  it("reads each axis on its own kind of space", () => {
    const none = { allPersonalSpaces: false, allTeamSpaces: false };
    expect([team, personal].map((s) => reachesKind(none, s.kind))).toEqual([false, false]);
    const teams = { allPersonalSpaces: false, allTeamSpaces: true };
    expect([team, personal].map((s) => reachesKind(teams, s.kind))).toEqual([true, false]);
    const personals = { allPersonalSpaces: true, allTeamSpaces: false };
    expect([team, personal].map((s) => reachesKind(personals, s.kind))).toEqual([false, true]);
  });
});

describe("reachesSpace", () => {
  const confined = { allPersonalSpaces: false, allTeamSpaces: false };

  it("always reaches its home, whatever the axes", () => {
    expect(reachesSpace({ ...confined, homeSpaceId: personal.id }, personal)).toBe(true);
  });

  it("reaches a chosen space of any kind: which kinds may be chosen is the writer's rule", () => {
    const subject = { ...confined, spaceIds: [team.id, personal.id] };
    expect(reachesSpace(subject, team)).toBe(true);
    expect(reachesSpace(subject, personal)).toBe(true);
    expect(reachesSpace(subject, otherPersonal)).toBe(false);
  });
});
