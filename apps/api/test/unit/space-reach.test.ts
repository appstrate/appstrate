// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { reachesKind, reachesSpace, type ReachSpace } from "../../src/services/space-reach.ts";

const team: ReachSpace = { id: "spc_team", kind: "team" };
const adminPersonal: ReachSpace = { id: "spc_admin", kind: "admin_personal" };
const memberPersonal: ReachSpace = { id: "spc_member", kind: "member_personal" };

describe("reachesKind", () => {
  it("reads each axis on its own kind of space", () => {
    const none = { personalSpaces: "none", allTeamSpaces: false } as const;
    expect([team, adminPersonal, memberPersonal].map((s) => reachesKind(none, s.kind))).toEqual([
      false,
      false,
      false,
    ]);
    const admins = { personalSpaces: "admins", allTeamSpaces: true } as const;
    expect([team, adminPersonal, memberPersonal].map((s) => reachesKind(admins, s.kind))).toEqual([
      true,
      true,
      false,
    ]);
    const all = { personalSpaces: "all", allTeamSpaces: false } as const;
    expect([team, adminPersonal, memberPersonal].map((s) => reachesKind(all, s.kind))).toEqual([
      false,
      true,
      true,
    ]);
  });
});

describe("reachesSpace", () => {
  const confined = { personalSpaces: "none", allTeamSpaces: false } as const;

  it("always reaches its home, whatever the axes", () => {
    expect(reachesSpace({ ...confined, homeSpaceId: memberPersonal.id }, memberPersonal)).toBe(
      true,
    );
  });

  it("reaches a chosen space of any kind: which kinds may be chosen is the writer's rule", () => {
    const subject = { ...confined, spaceIds: [team.id, memberPersonal.id] };
    expect(reachesSpace(subject, team)).toBe(true);
    expect(reachesSpace(subject, memberPersonal)).toBe(true);
    expect(reachesSpace(subject, adminPersonal)).toBe(false);
  });
});
