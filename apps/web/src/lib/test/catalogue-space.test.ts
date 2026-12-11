// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { spacePackagePermission } from "@appstrate/core/permissions";
import { catalogueSpaceId, catalogueSpaces } from "../catalogue-space.ts";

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

describe("catalogueSpaceId", () => {
  const eligible = [TEAM, MINE, OTHER];

  it("adds to no space for a reader working across « Tous les espaces »", () => {
    expect(catalogueSpaceId(eligible, "spc_team", "spc_other", "all")).toBeNull();
    expect(catalogueSpaceId(eligible, null, "spc_other", "spc_other")).toBe("spc_other");
  });

  it("defaults to the last single space when it is eligible", () => {
    expect(catalogueSpaceId(eligible, null, "spc_other", null)).toBe("spc_other");
  });

  it("falls back to the reader's personal space when the last one is not eligible", () => {
    expect(catalogueSpaceId(eligible, null, "spc_gone", null)).toBe("spc_me");
    expect(catalogueSpaceId(eligible, null, null, null)).toBe("spc_me");
  });

  it("falls back to the first eligible space with no personal one", () => {
    expect(catalogueSpaceId([TEAM, OTHER], null, "spc_gone", null)).toBe("spc_team");
  });

  it("lets an eligible pick outvote the default, and ignores an ineligible one", () => {
    expect(catalogueSpaceId(eligible, "spc_team", "spc_other", null)).toBe("spc_team");
    expect(catalogueSpaceId(eligible, "spc_gone", "spc_other", null)).toBe("spc_other");
  });

  it("has no space when none is eligible", () => {
    expect(catalogueSpaceId([], "spc_team", "spc_other", null)).toBeNull();
  });
});
