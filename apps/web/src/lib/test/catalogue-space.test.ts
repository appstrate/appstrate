// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { spacePackagePermission } from "@appstrate/core/permissions";
import { catalogueInstallPlan, catalogueSpaces } from "../catalogue-space.ts";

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

describe("catalogueInstallPlan", () => {
  const rows = ["a", "b", "c"];
  const granted: Record<string, string[]> = {
    spc_team: ["a", "b", "c"],
    spc_me: ["a"],
    spc_other: [],
  };
  const installs = (row: string, spaceId: string) => granted[spaceId]?.includes(row) ?? false;

  it("gives each space the rows it would receive, in the spaces' order", () => {
    const plan = catalogueInstallPlan([TEAM, MINE], rows, installs);
    expect(plan.map((entry) => [entry.space.id, entry.rows])).toEqual([
      ["spc_team", ["a", "b", "c"]],
      ["spc_me", ["a"]],
    ]);
  });

  it("leaves out a space with nothing to install", () => {
    expect(catalogueInstallPlan([TEAM, OTHER], rows, installs).map((e) => e.space.id)).toEqual([
      "spc_team",
    ]);
  });

  it("is empty without spaces or without rows", () => {
    expect(catalogueInstallPlan([], rows, installs)).toEqual([]);
    expect(catalogueInstallPlan([TEAM], [], installs)).toEqual([]);
  });
});
