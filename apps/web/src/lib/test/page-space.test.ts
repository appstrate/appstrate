// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { packageOfPage, packageReadSpaceId, pageSpaceId } from "../page-space.ts";

const space = (id: string, personal = false, access: "member" | "none" = "member") => ({
  id,
  personal,
  access,
});
const ME = space("spc_me", true);
const TEAM = space("spc_team");
const HOME = space("spc_home");

describe("pageSpaceId", () => {
  it("defaults a list to the reader's own personal space", () => {
    expect(pageSpaceId([TEAM, ME, HOME], null, undefined)).toBe("spc_me");
  });

  it("defaults a package's page to its home, else the personal space", () => {
    expect(pageSpaceId([TEAM, ME, HOME], null, "spc_home")).toBe("spc_home");
    // A home the reader cannot act in (not among the eligible spaces) is no default.
    expect(pageSpaceId([TEAM, ME], null, "spc_home")).toBe("spc_me");
    expect(pageSpaceId([TEAM, ME], null, null)).toBe("spc_me");
  });

  it("has no default when neither the home nor the personal space is eligible", () => {
    expect(pageSpaceId([TEAM, HOME], null, undefined)).toBeNull();
    expect(pageSpaceId([TEAM], null, "spc_home")).toBeNull();
    expect(pageSpaceId([], null, "spc_home")).toBeNull();
  });

  it("takes someone else's personal space for no default", () => {
    expect(pageSpaceId([space("spc_theirs", true, "none"), TEAM], null, undefined)).toBeNull();
  });

  it("takes the reader's pick over the default, while it is eligible", () => {
    expect(pageSpaceId([TEAM, ME, HOME], "spc_team", "spc_home")).toBe("spc_team");
    expect(pageSpaceId([ME, HOME], "spc_team", "spc_home")).toBe("spc_home");
  });
});

describe("packageOfPage", () => {
  const of = (pathname: string, route: Parameters<typeof packageOfPage>[1]) =>
    packageOfPage(pathname, route);

  it("names the package of its page, its tabs and runs included", () => {
    expect(
      of("/o/acme/s/all/agents/@acme/reporter", "/o/:org/s/:space/agents/:scope/:name"),
    ).toEqual({
      type: "agent",
      id: "@acme/reporter",
    });
    expect(
      of(
        "/o/acme/s/all/agents/@acme/reporter/runs/run_1",
        "/o/:org/s/:space/agents/:scope/:name/runs/:runId",
      ),
    ).toEqual({
      type: "agent",
      id: "@acme/reporter",
    });
    expect(
      of("/o/acme/s/all/integrations/@acme/crm", "/o/:org/s/:space/integrations/:scope/:name")
        ?.type,
    ).toBe("integration");
  });

  it("names none for a list or a page of another kind", () => {
    expect(of("/o/acme/s/all/agents", "/o/:org/s/:space/agents")).toBeUndefined();
    expect(
      of("/o/acme/s/all/integrations/new/mcp", "/o/:org/s/:space/integrations/new/mcp"),
    ).toBeUndefined();
    expect(of("/o/acme/s/all/schedules/sch_1", "/o/:org/s/:space/schedules/:id")).toBeUndefined();
    expect(of("/unknown", undefined)).toBeUndefined();
  });
});

describe("packageReadSpaceId", () => {
  const OTHER = space("spc_other");

  it("reads a package in the space picked on its page, where it is held", () => {
    expect(
      packageReadSpaceId(["spc_home", "spc_team"], [TEAM, HOME, ME], "spc_team", "spc_home"),
    ).toBe("spc_team");
    // A pick of a space not holding it is ignored.
    expect(packageReadSpaceId(["spc_home"], [TEAM, HOME, ME], "spc_team", "spc_home")).toBe(
      "spc_home",
    );
  });

  it("falls back to its home, then the reader's personal space, then the first holding it", () => {
    expect(packageReadSpaceId(["spc_home", "spc_me"], [ME, HOME], null, "spc_home")).toBe(
      "spc_home",
    );
    expect(packageReadSpaceId(["spc_team", "spc_me"], [TEAM, ME], null, "spc_home")).toBe("spc_me");
    expect(packageReadSpaceId(["spc_other", "spc_team"], [TEAM, OTHER], null, null)).toBe(
      "spc_other",
    );
  });

  it("never reads in a listed space the reader does not enter", () => {
    const closedHome = space("spc_home", false, "none");
    expect(packageReadSpaceId(["spc_home", "spc_team"], [closedHome, TEAM], null, "spc_home")).toBe(
      "spc_team",
    );
    expect(packageReadSpaceId(["spc_home"], [closedHome, TEAM], "spc_home", "spc_home")).toBeNull();
  });

  it("names no space the reader's listing lacks, nor any when none holds it", () => {
    expect(packageReadSpaceId(["spc_gone"], [TEAM], null, "spc_gone")).toBeNull();
    expect(packageReadSpaceId([], [TEAM, ME], null, null)).toBeNull();
  });
});
