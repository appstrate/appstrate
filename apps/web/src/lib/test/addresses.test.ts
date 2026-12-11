// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  accountPath,
  chatPath,
  orgHomePath,
  orgPath,
  packageListRest,
  packageRest,
  parseStudioSpace,
  readAddress,
  runRest,
  studioPath,
} from "../addresses.ts";

describe("address builders", () => {
  it("names the organization, and in the Studio the space", () => {
    expect(studioPath({ org: "acme", space: "all" })).toBe("/o/acme/s/all/dashboard");
    expect(studioPath({ org: "acme", space: "spc_1" }, "runs")).toBe("/o/acme/s/spc_1/runs");
    expect(orgPath("acme", "settings/members")).toBe("/o/acme/settings/members");
    expect(orgPath("acme", "me/access")).toBe("/o/acme/me/access");
    expect(orgHomePath("acme")).toBe("/o/acme");
    expect(chatPath("acme")).toBe("/o/acme/chat");
    expect(chatPath("acme", "cs_1")).toBe("/o/acme/chat/cs_1");
    expect(accountPath()).toBe("/account");
    expect(accountPath("security")).toBe("/account/security");
  });

  it("keeps a package id's `@` and `/` literal, the segments `:scope/:name` match", () => {
    expect(packageRest("agent", "@acme/triage")).toBe("agents/@acme/triage");
    expect(packageRest("integration", "@acme/gmail")).toBe("integrations/@acme/gmail");
    expect(packageRest("unknown", "@acme/x")).toBe("agents/@acme/x");
    expect(packageListRest("skill")).toBe("skills");
    expect(runRest("@acme/triage", "run_1")).toBe("agents/@acme/triage/runs/run_1");
  });
});

describe("readAddress", () => {
  it("reads the frame and the scope a pathname names", () => {
    expect(readAddress("/o/acme/s/all/agents/@a/b")).toEqual({
      frame: "studio",
      org: "acme",
      space: "all",
      rest: "agents/@a/b",
    });
    expect(readAddress("/o/acme/s/spc_1")).toEqual({
      frame: "studio",
      org: "acme",
      space: "spc_1",
      rest: "",
    });
    expect(readAddress("/o/acme/chat/cs_1")).toEqual({
      frame: "chat",
      org: "acme",
      rest: "chat/cs_1",
    });
    expect(readAddress("/o/acme/settings/members")).toEqual({
      frame: "organization",
      org: "acme",
      rest: "settings/members",
    });
    expect(readAddress("/o/acme")).toEqual({ frame: "organization", org: "acme", rest: "" });
    expect(readAddress("/account/general")).toEqual({ frame: "account", rest: "general" });
  });

  it("refuses a space segment the grammar does not know, and every former address", () => {
    expect(readAddress("/o/acme/s/marketing/agents")).toEqual({ frame: "other" });
    expect(readAddress("/o/acme/s/spc_/agents")).toEqual({ frame: "other" });
    expect(readAddress("/agents")).toEqual({ frame: "other" });
    expect(readAddress("/org-settings/members")).toEqual({ frame: "other" });
    expect(readAddress("/")).toEqual({ frame: "other" });
  });

  it("parses the space segment", () => {
    expect(parseStudioSpace("all")).toBe("all");
    expect(parseStudioSpace("spc_1")).toBe("spc_1");
    expect(parseStudioSpace("ALL")).toBeNull();
    expect(parseStudioSpace(undefined)).toBeNull();
  });
});
