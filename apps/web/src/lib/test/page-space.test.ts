// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { packageOfPage, pageSpaceId } from "../page-space.ts";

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
    expect(of("/agents/@acme/reporter", "/agents/:scope/:name")).toEqual({
      type: "agent",
      id: "@acme/reporter",
    });
    expect(of("/agents/@acme/reporter/runs/run_1", "/agents/:scope/:name/runs/:runId")).toEqual({
      type: "agent",
      id: "@acme/reporter",
    });
    expect(of("/skills/@acme/notes", "/skills/:scope/:name")?.type).toBe("skill");
    expect(of("/integrations/@acme/crm", "/integrations/:scope/:name")?.type).toBe("integration");
  });

  it("names none for a list or a page of another kind", () => {
    expect(of("/agents", "/agents")).toBeUndefined();
    expect(of("/integrations/new/mcp", "/integrations/new/mcp")).toBeUndefined();
    expect(of("/schedules/sch_1", "/schedules/:id")).toBeUndefined();
    expect(of("/unknown", undefined)).toBeUndefined();
  });
});
