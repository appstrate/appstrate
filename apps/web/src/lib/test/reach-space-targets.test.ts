// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { selectReachSpaceTargets } from "../reach-space-targets.ts";

const listed = (id: string, over: { personal?: boolean; access?: "member" | "none" } = {}) =>
  ({
    id,
    name: id,
    personal: false,
    access: "member",
    ...over,
  }) as Parameters<typeof selectReachSpaceTargets>[1][number];
const library = ["spc_team", "spc_mine", "spc_theirs", "spc_unlisted", "spc_closed"].map((id) => ({
  id,
  name: id,
}));
const listing = [
  listed("spc_team"),
  listed("spc_mine", { personal: true }),
  listed("spc_theirs", { personal: true, access: "none" }),
  listed("spc_closed", { access: "none" }),
];
const grants = (spaceId: string, permission: string) =>
  spaceId === "spc_team" && permission === "agents:share";
const ids = (teamOnly: boolean) =>
  selectReachSpaceTargets(library, listing, grants, { teamOnly }).map((t) => t.id);

describe("selectReachSpaceTargets", () => {
  it("leaves out the reader's own personal space and keeps other personal ones", () => {
    expect(ids(false)).toEqual(["spc_team", "spc_theirs", "spc_unlisted", "spc_closed"]);
  });

  it("leaves out every listed personal space with teamOnly", () => {
    expect(ids(true)).toEqual(["spc_team", "spc_unlisted", "spc_closed"]);
  });

  it("leaves out an orphaned personal space with teamOnly: the audience lists team spaces only", () => {
    const orphan = {
      ...listed("spc_orphan", { personal: true }),
      orphaned_at: "2026-01-01T00:00:00Z",
    };
    const withOrphan = selectReachSpaceTargets(
      [...library, { id: "spc_orphan", name: "spc_orphan" }],
      [...listing, orphan],
      grants,
      { teamOnly: true },
    );
    expect(withOrphan.map((t) => t.id)).not.toContain("spc_orphan");
  });

  it("flags membership from the listing: an unlisted or closed space is not entered", () => {
    const member = Object.fromEntries(
      selectReachSpaceTargets(library, listing, grants).map((t) => [t.id, t.member]),
    );
    expect(member).toEqual({
      spc_team: true,
      spc_theirs: false,
      spc_unlisted: false,
      spc_closed: false,
    });
  });

  it("asks the grants about the target's own space", () => {
    const [team, , unlisted] = selectReachSpaceTargets(library, listing, grants);
    expect(team?.governs("agents:share")).toBe(true);
    expect(unlisted?.governs("agents:share")).toBe(false);
  });
});
