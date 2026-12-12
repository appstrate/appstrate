// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { orgSettingsPath, runPath } from "../src/dashboard-addresses.ts";

describe("dashboard addresses", () => {
  it("names an organization's settings page by its slug", () => {
    expect(orgSettingsPath("acme", "billing")).toBe("/o/acme/settings/billing");
    expect(orgSettingsPath("acme", "members")).toBe("/o/acme/settings/members");
  });

  it("names a run's page in its space or under every space", () => {
    expect(runPath({ orgSlug: "acme", space: "spc_1" }, "@acme/triage", "run_1")).toBe(
      "/o/acme/s/spc_1/agents/@acme/triage/runs/run_1",
    );
    expect(runPath({ orgSlug: "acme", space: "all" }, "@acme/triage", "run_1")).toBe(
      "/o/acme/s/all/agents/@acme/triage/runs/run_1",
    );
    expect(runPath({ orgSlug: "acme", space: "spc_1" }, "@a/b", "run/1")).toBe(
      "/o/acme/s/spc_1/agents/@a/b/runs/run%2F1",
    );
  });
});
