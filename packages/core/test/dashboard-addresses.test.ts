// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  chatConversationPath,
  chatConversationRest,
  ORG_SETTINGS_SECTIONS,
  orgSettingsPath,
  runPath,
  runRest,
} from "../src/dashboard-addresses.ts";

describe("dashboard addresses", () => {
  it("names an organization's settings page by its slug or its id", () => {
    expect(orgSettingsPath("acme", "billing")).toBe("/o/acme/settings/billing");
    expect(orgSettingsPath("6f1c2b9e", "members")).toBe("/o/6f1c2b9e/settings/members");
    for (const section of ORG_SETTINGS_SECTIONS) {
      expect(orgSettingsPath("acme", section)).toBe(`/o/acme/settings/${section}`);
    }
  });

  it("names a run's page under a space segment, the path being that segment's rest", () => {
    expect(runRest("@acme/triage", "run/1")).toBe("agents/@acme/triage/runs/run%2F1");
    expect(runPath({ org: "acme", space: "all" }, "@acme/triage", "run/1")).toBe(
      `/o/acme/s/all/${runRest("@acme/triage", "run/1")}`,
    );
  });

  it("names a run's page in its space or under every space", () => {
    expect(runPath({ org: "acme", space: "spc_1" }, "@acme/triage", "run_1")).toBe(
      "/o/acme/s/spc_1/agents/@acme/triage/runs/run_1",
    );
    expect(runPath({ org: "acme", space: "all" }, "@acme/triage", "run_1")).toBe(
      "/o/acme/s/all/agents/@acme/triage/runs/run_1",
    );
    expect(runPath({ org: "acme", space: "spc_1" }, "@a/b", "run/1")).toBe(
      "/o/acme/s/spc_1/agents/@a/b/runs/run%2F1",
    );
  });

  it("names a conversation's page in its origin space or under every space", () => {
    expect(chatConversationRest("chs/1")).toBe("chat/chs%2F1");
    expect(chatConversationPath({ org: "org_1", space: "spc_1" }, "chs_1")).toBe(
      "/o/org_1/s/spc_1/chat/chs_1",
    );
    expect(chatConversationPath({ org: "org_1", space: "all" }, "chs/1")).toBe(
      "/o/org_1/s/all/chat/chs%2F1",
    );
  });
});
