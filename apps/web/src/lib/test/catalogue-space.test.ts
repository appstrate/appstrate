// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { spacePackagePermission } from "@appstrate/core/permissions";
import { catalogueBulkPick, catalogueBulkTarget, catalogueSpaces } from "../catalogue-space.ts";

const AGENT_ACTIVATE = spacePackagePermission("agent", "activate");
const SKILL_ACTIVATE = spacePackagePermission("skill", "activate");

const space = (
  id: string,
  permissions: string[],
  { personal = false, access = "member" }: { personal?: boolean; access?: "member" | "none" } = {},
) => ({ id, personal, access, permissions, shows_studio: true });

const TEAM = space("spc_team", [AGENT_ACTIVATE]);
const OTHER = space("spc_other", [AGENT_ACTIVATE]);
const MINE = space("spc_me", [], { personal: true });
const READER = space("spc_reader", [SKILL_ACTIVATE]);
const CLOSED = space("spc_closed", [AGENT_ACTIVATE], { access: "none" });

describe("catalogueSpaces", () => {
  it("keeps the spaces granting the type's activation, and the reader's own personal space", () => {
    const ids = catalogueSpaces([TEAM, READER, MINE, OTHER], "agent").map((s) => s.id);
    expect(ids).toEqual(["spc_team", "spc_me", "spc_other"]);
  });

  it("excludes a space the reader holds no role in, and a grant of another type", () => {
    expect(catalogueSpaces([CLOSED, READER], "agent")).toEqual([]);
    expect(catalogueSpaces([READER, TEAM], "skill").map((s) => s.id)).toEqual(["spc_reader"]);
  });

  it("excludes someone else's personal space", () => {
    const theirs = space("spc_theirs", [], { personal: true, access: "none" });
    expect(catalogueSpaces([theirs], "agent")).toEqual([]);
  });

  it("is empty before the listing answers", () => {
    expect(catalogueSpaces(undefined, "agent")).toEqual([]);
  });
});

describe("catalogueBulkTarget", () => {
  const candidates = [TEAM, MINE, OTHER];

  it("is the reader's pick, never a default, while there is a choice", () => {
    expect(catalogueBulkTarget(candidates, null)).toBeNull();
    expect(catalogueBulkTarget(candidates, "spc_other")).toBe("spc_other");
  });

  it("drops a pick that is not a candidate", () => {
    expect(catalogueBulkTarget(candidates, "spc_gone")).toBeNull();
  });

  it("is the only candidate when there is no choice, and none without one", () => {
    expect(catalogueBulkTarget([TEAM], null)).toBe("spc_team");
    expect(catalogueBulkTarget([], "spc_team")).toBeNull();
  });
});

describe("catalogueBulkPick", () => {
  it("keeps the pick while rows stay ticked", () => {
    expect(catalogueBulkPick(new Set(["a"]), "spc_other")).toBe("spc_other");
  });

  it("drops it once the selection empties, so the next selection starts over", () => {
    const pick = catalogueBulkPick(new Set(), "spc_other");
    expect(pick).toBeNull();
    // A new selection with a choice waits for a pick; one with a single candidate takes it.
    expect(catalogueBulkTarget([TEAM, OTHER], pick)).toBeNull();
    expect(catalogueBulkTarget([TEAM], pick)).toBe("spc_team");
  });
});
