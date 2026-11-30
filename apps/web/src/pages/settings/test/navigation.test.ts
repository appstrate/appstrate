// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  isUnder,
  routeVerdict,
  SETTINGS_INDEX,
  settingsScopeFromPath,
} from "../../../lib/route-access";
import {
  inSurface,
  settingsSurfaceFromPath,
  type SettingsSurface,
} from "../../../lib/settings-surface";
import {
  activeSettingsItem,
  activeSettingsSection,
  firstSettingsPath,
  scopeSelectorPlacement,
  settingsContentKey,
  visibleSettingsSections,
} from "../navigation";

type Features = Record<string, boolean>;

const ALL_FEATURES: Features = { oidc: true, billing: true, webhooks: true };
const NO_FEATURES: Features = {};

function sectionsFor(features: Features, granted: string[], inPersonalSpace = false) {
  const can = (permission: string) => granted.includes(permission);
  return visibleSettingsSections(
    (path) => routeVerdict(path, can, true, features, inPersonalSpace) === "granted",
  );
}

function destinations(features: Features, granted: string[], inPersonalSpace = false) {
  return sectionsFor(features, granted, inPersonalSpace).flatMap((section) =>
    section.items.map((item) => item.to),
  );
}

const orgEntries = (paths: string[]) => paths.filter((path) => isUnder(path, "/org-settings"));

const GUEST = ["org:read", "spaces:read", "models:read", "proxies:read"];

describe("unified settings navigation", () => {
  it("keeps collaborator SSO available independently of its activation state", () => {
    expect(destinations(ALL_FEATURES, ["oauth-clients:read"])).toContain("/org-settings/oauth");
  });

  it("lists every screen its route opens, on the read alone", () => {
    // A guest reads spaces, models and proxies so its runs resolve them: their
    // pages open read-only, so the rail lists them.
    expect(orgEntries(destinations(ALL_FEATURES, GUEST))).toEqual([
      "/org-settings/general",
      "/org-settings/spaces",
      "/org-settings/models",
      "/org-settings/proxies",
    ]);

    const member = orgEntries(
      destinations(ALL_FEATURES, ["org:read", "members:read", "roles:read"]),
    );
    expect(member).toEqual([
      "/org-settings/general",
      "/org-settings/members",
      "/org-settings/roles",
    ]);
  });

  it("never lists a screen its route refuses, whatever the write grant", () => {
    // `spaces:write` without the route's `spaces:read` reaches nothing.
    expect(destinations(ALL_FEATURES, ["spaces:write"])).not.toContain("/org-settings/spaces");
  });

  it("keeps a module's screen behind its module, whatever the permission", () => {
    const withoutModules = destinations(NO_FEATURES, [
      "oauth-clients:read",
      "access-grants:read",
      "billing:read",
      "webhooks:read",
      "space-settings:write",
    ]);
    expect(withoutModules).not.toContain("/org-settings/oauth");
    expect(withoutModules).not.toContain("/org-settings/access-grants");
    expect(withoutModules).not.toContain("/org-settings/billing");
    expect(withoutModules).not.toContain("/workspace-settings/auth");
    expect(withoutModules).not.toContain("/workspace-settings/oauth");
    expect(withoutModules).not.toContain("/workspace-settings/webhooks");
    expect(withoutModules).toContain("/workspace-settings/general");
  });

  it("lists end-users to whoever reads them", () => {
    expect(destinations(ALL_FEATURES, ["end-users:read"])).toContain(
      "/workspace-settings/end-users",
    );
    expect(destinations(ALL_FEATURES, [])).not.toContain("/workspace-settings/end-users");
  });

  it("opens webhooks on either level's read permission", () => {
    expect(destinations(ALL_FEATURES, ["org-webhooks:read"])).toContain(
      "/workspace-settings/webhooks",
    );
  });

  it("shows the RBAC screens exactly to the permissions their routes check", () => {
    const none = destinations(NO_FEATURES, []);
    expect(none).not.toContain("/org-settings/roles");
    expect(none).not.toContain("/workspace-settings/members");

    const granted = destinations(NO_FEATURES, ["roles:read", "space-members:read"]);
    expect(granted).toContain("/org-settings/roles");
    expect(granted).toContain("/workspace-settings/members");

    // A guest inviter reaches the members page without reading the roster.
    expect(destinations(NO_FEATURES, ["space-members:invite"])).toContain(
      "/workspace-settings/members",
    );
  });

  it("drops the team-space entries in a personal space, whatever the grants", () => {
    const all = [
      "space-settings:write",
      "space-members:read",
      "api-keys:read",
      "oauth-clients:read",
      "end-users:read",
      "webhooks:read",
    ];
    const shown = destinations(ALL_FEATURES, all, true);
    for (const path of [
      "/workspace-settings/members",
      "/workspace-settings/api-keys",
      "/workspace-settings/oauth",
      "/workspace-settings/end-users",
    ]) {
      expect(shown).not.toContain(path);
    }
    expect(shown).toContain("/workspace-settings/general");
    // Its deletes stay open there, so a row the space holds can always be removed.
    expect(shown).toContain("/workspace-settings/auth");
    // A webhook pinned to a personal space is accepted (201), so its page stays.
    expect(shown).toContain("/workspace-settings/webhooks");
  });
});

describe("end-user section", () => {
  const ADMIN = [
    "space-settings:write",
    "space-members:read",
    "api-keys:read",
    "oauth-clients:read",
    "end-users:read",
    "webhooks:read",
  ];
  const rail = (inPersonalSpace = false) =>
    sectionsFor(ALL_FEATURES, ADMIN, inPersonalSpace)
      .filter((section) => section.scope === "workspace")
      .map((section) => ({ group: section.labelKey, items: section.items.map((i) => i.to) }));

  it("keeps the screens about end users apart from the team's", () => {
    expect(rail()).toEqual([
      {
        group: "workspaceSettings.sectionGeneral",
        items: [
          "/workspace-settings/general",
          "/workspace-settings/members",
          "/workspace-settings/api-keys",
          "/workspace-settings/webhooks",
        ],
      },
      {
        group: "workspaceSettings.sectionEndUsers",
        items: [
          "/workspace-settings/end-users",
          "/workspace-settings/oauth",
          "/workspace-settings/auth",
        ],
      },
    ]);
  });

  it("keeps only the sign-in methods in a personal space, whose rows stay deletable", () => {
    expect(rail(true)).toEqual([
      {
        group: "workspaceSettings.sectionGeneral",
        items: ["/workspace-settings/general", "/workspace-settings/webhooks"],
      },
      { group: "workspaceSettings.sectionEndUsers", items: ["/workspace-settings/auth"] },
    ]);
  });

  it("names the group of the page shown, which the breadcrumb links to", () => {
    const sections = sectionsFor(ALL_FEATURES, ADMIN);
    expect(activeSettingsSection(sections, "/workspace-settings/auth")?.labelKey).toBe(
      "workspaceSettings.sectionEndUsers",
    );
    expect(activeSettingsSection(sections, "/workspace-settings/webhooks/wh_1")?.labelKey).toBe(
      "workspaceSettings.sectionGeneral",
    );
    expect(activeSettingsSection(sections, "/workspace-settings/unknown")).toBeUndefined();
  });

  it("heads the space selector with the space's name, even when only end-user screens show", () => {
    const placements = (granted: string[]) => {
      const sections = sectionsFor(ALL_FEATURES, granted);
      return sections.map((section, index) => [
        section.labelKey,
        scopeSelectorPlacement(sections, index),
      ]);
    };
    expect(placements(ADMIN)).toEqual([
      ["source.org", "group"],
      ["workspaceSettings.sectionGeneral", "group"],
      ["workspaceSettings.sectionEndUsers", null],
      ["preferences.sectionAccount", "group"],
    ]);
    // A reader of end users alone: the selector must not read as a pick among end users.
    expect(placements(["end-users:read"])).toEqual([
      ["workspaceSettings.sectionEndUsers", "heading"],
      ["preferences.sectionAccount", "group"],
    ]);
  });
});

describe("settings index", () => {
  it("opens each scope on its own first entry", () => {
    const admin = sectionsFor(ALL_FEATURES, [...GUEST, "space-settings:write", "api-keys:read"]);
    expect(firstSettingsPath(admin, "organization")).toBe("/org-settings/general");
    expect(firstSettingsPath(admin, "workspace")).toBe("/workspace-settings/general");
    // The first entry the scope lists, not its General page.
    const reader = sectionsFor(ALL_FEATURES, ["api-keys:read"]);
    expect(firstSettingsPath(reader, "workspace")).toBe("/workspace-settings/api-keys");
  });

  it("stays in its scope when the scope lists nothing: its General page says why", () => {
    const guest = sectionsFor(ALL_FEATURES, GUEST);
    expect(firstSettingsPath(guest, "workspace")).toBe("/workspace-settings/general");
    expect(firstSettingsPath([], "organization")).toBe("/org-settings/general");
  });
});

describe("account section (/preferences)", () => {
  const OWN_ACCOUNT_PAGES = [
    "/preferences/general",
    "/preferences/appearance",
    "/preferences/security",
    "/preferences/connections",
    "/preferences/mcp-access",
  ];

  it("is built for a caller with no organization or space permission", () => {
    const sections = sectionsFor(NO_FEATURES, []);
    const account = sections.find((section) => section.scope === "account");
    expect(account?.items.map((item): string => item.to)).toEqual(OWN_ACCOUNT_PAGES);
    expect(firstSettingsPath(sections, "account")).toBe("/preferences/general");
  });

  it("lists devices and apps only with the oidc module, which issues them", () => {
    expect(destinations(NO_FEATURES, [])).not.toContain("/preferences/devices");
    expect(destinations(ALL_FEATURES, [])).toContain("/preferences/devices");
  });

  it("lists the caller's model keys only where their route opens", () => {
    expect(destinations(NO_FEATURES, [])).not.toContain("/preferences/models");
    expect(destinations(NO_FEATURES, ["model-provider-credentials:read"])).toContain(
      "/preferences/models",
    );
  });
});

describe("settings surfaces", () => {
  const sections = sectionsFor(ALL_FEATURES, [...GUEST, "space-settings:write"]);
  const scopes = (surface: SettingsSurface) =>
    inSurface(sections, surface).map((section) => section.scope);

  it("lists what the caller administers in Settings and their own account in Preferences", () => {
    // The workspace spans two groups: its team, then its end users.
    expect(scopes("settings")).toEqual(["organization", "workspace", "workspace"]);
    expect(scopes("preferences")).toEqual(["account"]);
  });

  it("reads the dialog off the URL", () => {
    expect(settingsSurfaceFromPath("/org-settings/models")).toBe("settings");
    expect(settingsSurfaceFromPath("/workspace-settings/webhooks/wh_1")).toBe("settings");
    expect(settingsSurfaceFromPath("/preferences")).toBe("preferences");
    expect(settingsSurfaceFromPath("/preferences/models")).toBe("preferences");
    expect(settingsSurfaceFromPath("/catalogue/installed/agent")).toBeUndefined();
    expect(settingsSurfaceFromPath("/preferencesx")).toBeUndefined();
  });
});

describe("active settings entry", () => {
  const sections = sectionsFor(ALL_FEATURES, GUEST);

  it("names the entry of the page shown, nested URLs included, in every scope", () => {
    expect(activeSettingsItem(sections, "/org-settings/general")?.to).toBe("/org-settings/general");
    expect(activeSettingsItem(sections, "/preferences/security")?.to).toBe("/preferences/security");
    expect(activeSettingsItem(sections, "/preferences/security/x")?.to).toBe(
      "/preferences/security",
    );
  });

  it("names none on a URL the rail does not list", () => {
    // A guest on /org-settings/members: the page is refused and the entry hidden.
    expect(activeSettingsItem(sections, "/org-settings/members")).toBeUndefined();
    expect(activeSettingsItem(sections, "/org-settings/unknown")).toBeUndefined();
    expect(activeSettingsItem(sections, "/preferences/generalx")).toBeUndefined();
  });
});

describe("index URLs", () => {
  it("gives each page the index of its own scope, which the breadcrumb root links to", () => {
    expect(SETTINGS_INDEX[settingsScopeFromPath("/org-settings/models")]).toBe("/org-settings");
    expect(SETTINGS_INDEX[settingsScopeFromPath("/workspace-settings/webhooks/wh_1")]).toBe(
      "/workspace-settings",
    );
    expect(SETTINGS_INDEX[settingsScopeFromPath("/preferences/models")]).toBe("/preferences");
  });
});

describe("settings scope", () => {
  it("reads the scope off the URL, segment by segment", () => {
    expect(settingsScopeFromPath("/org-settings/models")).toBe("organization");
    expect(settingsScopeFromPath("/workspace-settings/end-users")).toBe("workspace");
    expect(settingsScopeFromPath("/preferences/models")).toBe("account");
    expect(settingsScopeFromPath("/preferences")).toBe("account");
  });

  it("remounts the content only when its own scope changes", () => {
    expect(settingsContentKey("/org-settings/models", "org-a", "ws-a")).toBe("organization:org-a");
    expect(settingsContentKey("/org-settings/models", "org-a", "ws-b")).toBe("organization:org-a");
    expect(settingsContentKey("/workspace-settings/end-users", "org-a", "ws-a")).toBe(
      "workspace:org-a:ws-a",
    );
    expect(settingsContentKey("/workspace-settings/end-users", "org-a", "ws-b")).toBe(
      "workspace:org-a:ws-b",
    );
    expect(settingsContentKey("/preferences/models", "org-a", "ws-a")).toBe("account:org-a");
    expect(settingsContentKey("/preferences/models", "org-a", "ws-b")).toBe("account:org-a");
  });
});
