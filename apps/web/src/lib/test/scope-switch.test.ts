// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { spaceSwitchTarget } from "../scope-switch.ts";

const at = (pathname: string, search = "", hash = "") => ({ pathname, search, hash });

describe("spaceSwitchTarget", () => {
  it("replaces the segment and keeps the rest of the address", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/agents/@a/b", "", "#runs"), "spc_2")).toBe(
      "/o/acme/s/spc_2/agents/@a/b#runs",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/runs"), "all")).toBe("/o/acme/s/all/runs");
  });

  it("drops the list's space filter, which narrows `all` only", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/all/runs", "?space=spc_1&status=failed"), "spc_2")).toBe(
      "/o/acme/s/spc_2/runs?status=failed",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/runs", "?status=failed"), "all")).toBe(
      "/o/acme/s/all/runs?status=failed",
    );
  });

  it("lands on the dashboard when the page does not take the new scope", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/settings/members"), "all")).toBe(
      "/o/acme/s/all/dashboard",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/settings/members"), "spc_2")).toBe(
      "/o/acme/s/spc_2/settings/members",
    );
  });

  it("sends a resource of one space to its parent list in another space, keeps it under `all`", () => {
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/agents/@a/b/runs/run_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/runs",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/schedules/sch_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/schedules",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/files/fil_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/files",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/notifications/ntf_1"), "spc_2")).toBe(
      "/o/acme/s/spc_2/dashboard",
    );
    expect(spaceSwitchTarget(at("/o/acme/s/spc_1/schedules/sch_1"), "all")).toBe(
      "/o/acme/s/all/schedules/sch_1",
    );
  });

  it("opens the Studio from the chat and the Organization frame", () => {
    expect(spaceSwitchTarget(at("/o/acme/chat/cs_1"), "spc_2")).toBe("/o/acme/s/spc_2/dashboard");
    expect(spaceSwitchTarget(at("/o/acme/settings/members"), "all")).toBe(
      "/o/acme/s/all/dashboard",
    );
  });
});
