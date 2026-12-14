// SPDX-License-Identifier: Apache-2.0

/**
 * What the signed-in tree declares at an address (`RouteHandle`, folded by `routeHandleOf`): the
 * organization gate's bypass, the Organization shell's layout, the settings scope and a rail
 * shell's index, read off the matches of concrete URLs, not-found addresses included.
 */

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../test/theme-env.ts";
import type { RouteHandle } from "../../hooks/use-route-handle.ts";

// The Instance shell, eager in its tables, reads the theme store on import.
installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { routeHandleAt } = await import("../../test/route-tree.ts");

/** Each URL and the value the trait takes there. */
function table<K extends keyof RouteHandle>(trait: K, rows: [string, RouteHandle[K]][]) {
  for (const [url, value] of rows) {
    expect({ url, [trait]: routeHandleAt(url)[trait] }).toEqual({ url, [trait]: value });
  }
}

describe("the organization gate", () => {
  it("opens the Account shell to a reader of no organization", () => {
    table("orgLess", [
      ["/account", true],
      ["/account/security", true],
      ["/account/no-such-page", true],
    ]);
  });

  it("opens the org-less entry pages, segment by segment, their unknown addresses included", () => {
    table("orgLess", [
      ["/onboarding/create", true],
      ["/invite/tok_1", true],
      ["/welcome", true],
      ["/auth/callback", true],
      ["/onboarding", true],
      ["/onboarding/no-such-step", true],
      ["/invite", true],
      ["/invite/tok_1/x", true],
      ["/welcome/x", true],
      ["/auth/callback/x", true],
      ["/accounting", undefined],
      ["/welcomex", undefined],
    ]);
  });

  it("gates every organization address, its onboarding steps included", () => {
    table("orgLess", [
      ["/o/acme/onboarding/plan", undefined],
      ["/o/acme/s/all/agents", undefined],
      ["/o/acme", undefined],
      ["/", undefined],
      ["/no-such-page", undefined],
    ]);
  });
});

describe("the Organization shell's layout", () => {
  it("draws the catalogue's on its pages and its sheets, and on an unknown address under them", () => {
    table("organizationLayout", [
      ["/o/acme/catalogue", "catalogue"],
      ["/o/acme/catalogue/agent", "catalogue"],
      ["/o/acme/packages/@acme/notes", "catalogue"],
      ["/o/acme/packages/@acme/notes/versions/1.0.0", "catalogue"],
      ["/o/acme/catalogue/agent/x", "catalogue"],
      ["/o/acme/packages", "catalogue"],
      ["/o/acme/packages/@acme", "catalogue"],
    ]);
  });

  it("draws the onboarding's on its steps, and on an unknown address under them", () => {
    table("organizationLayout", [
      ["/o/acme/onboarding/plan", "onboarding"],
      ["/o/acme/onboarding", "onboarding"],
      ["/o/acme/onboarding/no-such-step", "onboarding"],
    ]);
  });

  it("declares none everywhere else: the settings', the trait being absent", () => {
    table("organizationLayout", [
      ["/o/acme/settings", undefined],
      ["/o/acme/settings/members", undefined],
      ["/o/acme/me/access", undefined],
      ["/o/acme/settings/no-such-page", undefined],
      ["/o/acme/no-such-page", undefined],
      ["/o/acme/cataloguex", undefined],
    ]);
  });
});

describe("settings scopes", () => {
  it("reads the scope a concrete address lies under, segment by segment", () => {
    table("settingsScope", [
      ["/o/acme/settings/members", "organization"],
      ["/o/acme/settings", "organization"],
      ["/o/acme/me/access", "me"],
      ["/o/acme/me", "me"],
      ["/o/acme/s/spc_1/settings/webhooks/wh_1", "workspace"],
      ["/o/acme/s/spc_a/settings/end-users", "workspace"],
      ["/o/acme/s/all/settings/general", "workspace"],
      ["/o/acme/s/spc_1/settings", "workspace"],
      ["/account/security", "account"],
      ["/account", "account"],
      ["/o/acme/catalogue/agent", undefined],
      ["/o/acme/s/all/agents", undefined],
      ["/o/acme/settingsx", undefined],
    ]);
  });

  it("keeps an unknown settings address under its scope, in the pane that says it does not exist", () => {
    table("settingsScope", [
      ["/o/acme/settings/no-such-page", "organization"],
      ["/o/acme/me/no-such-page", "me"],
      ["/account/no-such-page", "account"],
    ]);
  });

  it("names no scope for an unknown space settings address: the Work shell's not-found page, no settings pane", () => {
    expect(routeHandleAt("/o/acme/s/spc_1/settings/no-such-page").settingsScope).toBeUndefined();
  });
});

describe("a rail shell's index", () => {
  it("tells it, whose phone page is the list, from its pages", () => {
    table("sectionList", [
      ["/account", true],
      ["/o/acme/settings", true],
      ["/o/acme/me", true],
      ["/o/acme/catalogue", true],
      ["/o/acme/settings/", true],
      // A space's index is no list: its sections are the Studio sidebar's group.
      ["/o/acme/s/spc_1/settings", undefined],
      ["/o/acme/settings/general", undefined],
      ["/account/security", undefined],
      ["/o/acme/catalogue/agent", undefined],
      ["/o/acme/packages/@acme/notes", undefined],
      ["/o/acme/onboarding/plan", undefined],
    ]);
  });
});
