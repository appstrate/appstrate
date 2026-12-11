// SPDX-License-Identifier: Apache-2.0

/**
 * The server writes dashboard addresses where no browser builds them (`@appstrate/core/dashboard-addresses`):
 * they must be the addresses this app builds and routes. The section unions are held equal by the
 * compiler (`SAME_SECTIONS`), the paths by the cases below.
 */

import { describe, expect, it } from "bun:test";
import {
  orgSettingsPath,
  runPath,
  type OrgSettingsSection as ServerOrgSettingsSection,
} from "@appstrate/core/dashboard-addresses";
import {
  ORG_SETTINGS_SECTIONS,
  orgPath,
  runRest,
  studioPath,
  type OrgSettingsSection,
} from "../addresses";
import { addressOf } from "../../pages/settings/navigation";
import { ROUTE_ACCESS } from "../route-access";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const SAME_SECTIONS: Same<ServerOrgSettingsSection, OrgSettingsSection> = true;

describe("dashboard addresses the server writes", () => {
  it("names the same organization settings sections", () => {
    expect(SAME_SECTIONS).toBe(true);
  });

  it("builds each organization settings page as this app builds and routes it", () => {
    for (const section of ORG_SETTINGS_SECTIONS) {
      const path = orgSettingsPath("acme", section);
      expect(path).toBe(orgPath("acme", `settings/${section}`));
      const pattern = `/o/:org/settings/${section}` as const;
      expect(pattern in ROUTE_ACCESS).toBe(true);
      expect(path).toBe(addressOf(pattern, { org: "acme" }));
    }
  });

  it("builds a run's page as this app builds it, in a space or under every space", () => {
    for (const space of ["spc_1", "all"] as const) {
      for (const runId of ["run_1", "run/1"]) {
        expect(runPath({ orgSlug: "acme", space }, "@acme/triage", runId)).toBe(
          studioPath({ org: "acme", space }, runRest("@acme/triage", runId)),
        );
      }
    }
  });
});
