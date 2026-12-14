// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { packageReadSpaceId, preferredReadSpaceId } from "../read-space.ts";

const space = (id: string, personal = false, access: "member" | "none" = "member") => ({
  id,
  personal,
  access,
});
const ME = space("spc_me", true);
const TEAM = space("spc_team");
const HOME = space("spc_home");

describe("preferredReadSpaceId", () => {
  it("defaults to the reader's own personal space", () => {
    expect(preferredReadSpaceId([TEAM, ME, HOME], null, undefined)).toBe("spc_me");
  });

  it("defaults to the package's home, else the personal space", () => {
    expect(preferredReadSpaceId([TEAM, ME, HOME], null, "spc_home")).toBe("spc_home");
    // A home the reader cannot act in (not among the eligible spaces) is no default.
    expect(preferredReadSpaceId([TEAM, ME], null, "spc_home")).toBe("spc_me");
    expect(preferredReadSpaceId([TEAM, ME], null, null)).toBe("spc_me");
  });

  it("has no default when neither the home nor the personal space is eligible", () => {
    expect(preferredReadSpaceId([TEAM, HOME], null, undefined)).toBeNull();
    expect(preferredReadSpaceId([TEAM], null, "spc_home")).toBeNull();
    expect(preferredReadSpaceId([], null, "spc_home")).toBeNull();
  });

  it("takes someone else's personal space for no default", () => {
    expect(
      preferredReadSpaceId([space("spc_theirs", true, "none"), TEAM], null, undefined),
    ).toBeNull();
  });

  it("takes the reader's pick over the default, while it is eligible", () => {
    expect(preferredReadSpaceId([TEAM, ME, HOME], "spc_team", "spc_home")).toBe("spc_team");
    expect(preferredReadSpaceId([ME, HOME], "spc_team", "spc_home")).toBe("spc_home");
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
