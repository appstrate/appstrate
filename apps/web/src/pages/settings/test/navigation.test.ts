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
  settingsTabsAt,
  type SettingsSurface,
} from "../../../lib/settings-surface";
import {
  activeSettingsItem,
  activeSettingsSection,
  firstSettingsPath,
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

/** Every screen the rail leads to: each entry's page, or each of its tabs. */
function destinations(features: Features, granted: string[], inPersonalSpace = false) {
  return sectionsFor(features, granted, inPersonalSpace).flatMap((section) =>
    section.items.flatMap((item) => (item.tabs ?? [item]).map((page) => page.to)),
  );
}

const orgEntries = (paths: string[]) => paths.filter((path) => isUnder(path, "/org-settings"));

const GUEST = ["org:read", "spaces:read", "models:read", "proxies:read"];
/** Every workspace screen's read, as a team-space admin holds them. */
const SPACE_ADMIN = [
  "space-settings:write",
  "space-members:read",
  "api-keys:read",
  "oauth-clients:read",
  "end-users:read",
  "webhooks:read",
];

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
      "/org-settings/my-access",
    ]);

    const member = orgEntries(
      destinations(ALL_FEATURES, ["org:read", "members:read", "roles:read"]),
    );
    expect(member).toEqual([
      "/org-settings/general",
      "/org-settings/members",
      "/org-settings/roles",
      "/org-settings/my-access",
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
    expect(withoutModules).not.toContain("/workspace-settings/end-users/sign-in-methods");
    expect(withoutModules).not.toContain("/workspace-settings/end-users/sso");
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
    const shown = destinations(ALL_FEATURES, SPACE_ADMIN, true);
    for (const path of [
      "/workspace-settings/members",
      "/workspace-settings/api-keys",
      "/workspace-settings/end-users/sso",
      "/workspace-settings/end-users",
    ]) {
      expect(shown).not.toContain(path);
    }
    expect(shown).toContain("/workspace-settings/general");
    // Its deletes stay open there, so a row the space holds can always be removed.
    expect(shown).toContain("/workspace-settings/end-users/sign-in-methods");
    // A webhook pinned to a personal space is accepted (201), so its page stays.
    expect(shown).toContain("/workspace-settings/webhooks");
  });
});

describe("my access entry", () => {
  /** A team-space operator and viewer: no workspace screen of their own to administer. */
  const OPERATOR = ["agents:read", "agents:run", "runs:read", "files:read", "schedules:read"];
  const VIEWER = ["agents:read", "runs:read", "files:read", "schedules:read"];

  it("is listed to every member, guest included, whatever their role in the space", () => {
    for (const granted of [[], GUEST, OPERATOR, VIEWER, SPACE_ADMIN]) {
      expect(destinations(NO_FEATURES, granted)).toContain("/org-settings/my-access");
      expect(destinations(NO_FEATURES, granted, true)).toContain("/org-settings/my-access");
    }
  });

  it("is the organization scope's last entry, so its index opens on what the caller administers", () => {
    const organization = sectionsFor(ALL_FEATURES, GUEST).find(
      (section) => section.scope === "organization",
    );
    const items = organization?.items ?? [];
    expect(items[items.length - 1]?.to).toBe("/org-settings/my-access");
    expect(firstSettingsPath(sectionsFor(ALL_FEATURES, GUEST), "organization")).toBe(
      "/org-settings/general",
    );
  });

  it("leaves no workspace entry to an operator or a viewer: the rail drops the scope", () => {
    for (const granted of [OPERATOR, VIEWER]) {
      const sections = sectionsFor(ALL_FEATURES, granted);
      expect(sections.map((section) => section.scope)).not.toContain("workspace");
      // Its index then opens its General page, whose gate says why it is refused.
      expect(firstSettingsPath(sections, "workspace")).toBe("/workspace-settings/general");
    }
  });
});

describe("end users entry", () => {
  const SIGN_IN = "/workspace-settings/end-users/sign-in-methods";
  const endUsers = (granted: string[], inPersonalSpace = false) =>
    sectionsFor(ALL_FEATURES, granted, inPersonalSpace)
      .flatMap((section) => section.items)
      .find((item) => item.labelKey === "endUsers.title");

  it("is one workspace entry whose tabs are the end users' screens", () => {
    const workspace = sectionsFor(ALL_FEATURES, SPACE_ADMIN).find(
      (section) => section.scope === "workspace",
    );
    expect(workspace?.items.map((item) => item.labelKey)).toEqual([
      "orgSettings.tabGeneral",
      "spaceMembers.tabTitle",
      "orgSettings.tabApiKeys",
      "webhooks.pageTitle",
      "endUsers.title",
    ]);
    expect(endUsers(SPACE_ADMIN)).toMatchObject({
      to: "/workspace-settings/end-users",
      tabs: [
        { to: "/workspace-settings/end-users", labelKey: "endUsers.tabAccounts" },
        { to: "/workspace-settings/end-users/sso", labelKey: "spaceSettings.tabOauth" },
        { to: SIGN_IN, labelKey: "spaceAuth.tabTitle" },
      ],
    });
  });

  it("lists only the tabs the caller reaches, and opens on the first", () => {
    // A personal space keeps the sign-in methods alone, whose rows stay deletable.
    expect(endUsers(SPACE_ADMIN, true)).toMatchObject({
      to: SIGN_IN,
      tabs: [{ to: SIGN_IN }],
    });
    expect(endUsers(["end-users:read"])?.tabs?.map((tab) => tab.to)).toEqual([
      "/workspace-settings/end-users",
    ]);
    // No tab reached, no entry.
    expect(endUsers(["space-members:read"])).toBeUndefined();
  });

  it("stays the active entry on each of its tabs, which the breadcrumb ends on", () => {
    const sections = sectionsFor(ALL_FEATURES, SPACE_ADMIN);
    for (const path of [
      "/workspace-settings/end-users",
      "/workspace-settings/end-users/sso",
      SIGN_IN,
    ]) {
      expect(activeSettingsItem(sections, path)?.labelKey).toBe("endUsers.title");
      expect(activeSettingsSection(sections, path)?.scope).toBe("workspace");
    }
    // In a personal space, on its one tab and on a tab the space takes away (the page says
    // it is not there): still the entry, so the tabs left stay in reach.
    const personal = sectionsFor(ALL_FEATURES, SPACE_ADMIN, true);
    for (const path of [
      SIGN_IN,
      "/workspace-settings/end-users",
      "/workspace-settings/end-users/sso",
    ]) {
      expect(activeSettingsItem(personal, path)?.tabs?.map((tab) => tab.to)).toEqual([SIGN_IN]);
    }
  });

  it("holds every tab's place while the permissions load", () => {
    expect(settingsTabsAt("/workspace-settings/end-users/sso")?.map((tab) => tab.to)).toEqual([
      "/workspace-settings/end-users",
      "/workspace-settings/end-users/sso",
      SIGN_IN,
    ]);
    expect(settingsTabsAt("/workspace-settings/members")).toBeUndefined();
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
    expect(firstSettingsPath([], "workspace")).toBe("/workspace-settings/general");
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
    expect(scopes("settings")).toEqual(["organization", "workspace"]);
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
