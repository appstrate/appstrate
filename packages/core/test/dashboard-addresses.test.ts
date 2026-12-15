// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  ALL_SPACES,
  ORG_SETTINGS_SECTIONS,
  isSpaceId,
  orgPrefix,
  orgSettingsPath,
  parseSpaceSegment,
  runPath,
  runRest,
  spacePrefix,
} from "../src/dashboard-addresses.ts";

const ORG_ID = "6f1c2b9e-3d4a-4f5b-8c7d-0e1f2a3b4c5d";

describe("dashboard addresses", () => {
  it("reads a space segment: every space, or one space id", () => {
    expect(parseSpaceSegment("all")).toBe(ALL_SPACES);
    expect(parseSpaceSegment("spc_1")).toBe("spc_1");
    expect(parseSpaceSegment("spc_")).toBeNull();
    expect(parseSpaceSegment("settings")).toBeNull();
    expect(parseSpaceSegment(undefined)).toBeNull();
    expect(isSpaceId("spc_1")).toBe(true);
    expect(isSpaceId(ALL_SPACES)).toBe(false);
  });

  it("builds every address under the organization's prefix, by slug or by id", () => {
    expect(orgPrefix("acme")).toBe("/o/acme");
    expect(spacePrefix("acme", "all")).toBe("/o/acme/s/all");
    expect(spacePrefix(ORG_ID, "spc_1")).toBe(`/o/${ORG_ID}/s/spc_1`);
  });

  it("names an organization's settings page", () => {
    expect(orgSettingsPath("acme", "billing")).toBe("/o/acme/settings/billing");
    expect(orgSettingsPath(ORG_ID, "billing")).toBe(`/o/${ORG_ID}/settings/billing`);
    for (const section of ORG_SETTINGS_SECTIONS) {
      expect(orgSettingsPath("acme", section)).toBe(`${orgPrefix("acme")}/settings/${section}`);
    }
  });

  it("names a run's page under a space segment, the path being that segment's rest", () => {
    expect(runRest("@acme/triage", "run/1")).toBe("agents/@acme/triage/runs/run%2F1");
    expect(runPath({ org: "acme", space: "all" }, "@acme/triage", "run/1")).toBe(
      `${spacePrefix("acme", "all")}/${runRest("@acme/triage", "run/1")}`,
    );
  });

  it("names a run's page in its space or under every space", () => {
    expect(runPath({ org: ORG_ID, space: "spc_1" }, "@acme/triage", "run_1")).toBe(
      `/o/${ORG_ID}/s/spc_1/agents/@acme/triage/runs/run_1`,
    );
    expect(runPath({ org: "acme", space: "all" }, "@acme/triage", "run_1")).toBe(
      "/o/acme/s/all/agents/@acme/triage/runs/run_1",
    );
    expect(runPath({ org: "acme", space: "spc_1" }, "@a/b", "run/1")).toBe(
      "/o/acme/s/spc_1/agents/@a/b/runs/run%2F1",
    );
  });
});
