// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  isUnder,
  routeVerdict,
  SETTINGS_INDEX,
  settingsScopeFromPath,
  type SettingsScope,
} from "../../../lib/route-access";
import { settingsTabsAt } from "../../../lib/settings-surface";
import {
  activeSettingsItem,
  firstSettingsPath,
  settingsContentKey,
  settingsIndexOf,
  visibleSettingsSections,
  addressOf,
} from "../navigation";

type Features = Record<string, boolean>;

const ALL_FEATURES: Features = { oidc: true, mcp: true, billing: true, webhooks: true };
const NO_FEATURES: Features = {};

const ADDRESS = { org: "acme", space: "spc_a" };
const ACCOUNT_ADDRESS = {};
const ALL_SCOPES: SettingsScope[] = ["organization", "me", "workspace", "account"];

function sectionsFor(
  features: Features,
  granted: string[],
  inPersonalSpace = false,
  scopes: readonly SettingsScope[] = ALL_SCOPES,
) {
  const can = (permission: string) => granted.includes(permission);
  return visibleSettingsSections(
    scopes,
    ADDRESS,
    (path) => routeVerdict(path, can, true, features, inPersonalSpace) === "granted",
  );
}

/** Every screen the rail leads to: each entry's page, or each of its tabs. */
function destinations(features: Features, granted: string[], inPersonalSpace = false) {
  return sectionsFor(features, granted, inPersonalSpace).flatMap((section) =>
    section.items.flatMap((item) => (item.tabs ?? [item]).map((page) => page.to)),
  );
}

const ORG = "/o/acme/settings";
const ME = "/o/acme/me";
const SPACE = "/o/acme/s/spc_a/settings";

const orgEntries = (paths: string[]) => paths.filter((path) => isUnder(path, ORG));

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

describe("addressOf", () => {
  it("fills a pattern's organization and space from the scope", () => {
    expect(addressOf("/o/:org/settings/members", { org: "acme" })).toBe("/o/acme/settings/members");
    expect(
      addressOf("/o/:org/s/:space/settings/webhooks/:id", { org: "acme", space: "spc_1" }),
    ).toBe("/o/acme/s/spc_1/settings/webhooks/:id");
    expect(addressOf("/account/security", {})).toBe("/account/security");
  });
});

describe("unified settings navigation", () => {
  it("keeps collaborator SSO available independently of its activation state", () => {
    expect(destinations(ALL_FEATURES, ["oauth-clients:read"])).toContain(`${ORG}/oauth`);
  });

  it("lists every screen its route opens, on the read alone", () => {
    // A guest reads spaces, models and proxies so its runs resolve them: their
    // pages open read-only, so the rail lists them.
    expect(orgEntries(destinations(ALL_FEATURES, GUEST))).toEqual([
      `${ORG}/general`,
      `${ORG}/spaces`,
      `${ORG}/models`,
      `${ORG}/proxies`,
    ]);

    const member = orgEntries(
      destinations(ALL_FEATURES, ["org:read", "members:read", "roles:read"]),
    );
    expect(member).toEqual([`${ORG}/general`, `${ORG}/members`, `${ORG}/roles`]);
  });

  it("never lists a screen its route refuses, whatever the write grant", () => {
    // `spaces:write` without the route's `spaces:read` reaches nothing.
    expect(destinations(ALL_FEATURES, ["spaces:write"])).not.toContain(`${ORG}/spaces`);
  });

  it("keeps a module's screen behind its module, whatever the permission", () => {
    const withoutModules = destinations(NO_FEATURES, [
      "oauth-clients:read",
      "billing:read",
      "webhooks:read",
      "space-settings:write",
    ]);
    expect(withoutModules).not.toContain(`${ORG}/oauth`);
    expect(withoutModules).not.toContain(`${ORG}/billing`);
    expect(withoutModules).not.toContain(`${SPACE}/end-users/sign-in-methods`);
    expect(withoutModules).not.toContain(`${SPACE}/end-users/sso`);
    expect(withoutModules).not.toContain(`${SPACE}/webhooks`);
    expect(withoutModules).toContain(`${SPACE}/general`);
  });

  it("lists end-users to whoever reads them", () => {
    expect(destinations(ALL_FEATURES, ["end-users:read"])).toContain(`${SPACE}/end-users`);
    expect(destinations(ALL_FEATURES, [])).not.toContain(`${SPACE}/end-users`);
  });

  it("opens webhooks on either level's read permission", () => {
    expect(destinations(ALL_FEATURES, ["org-webhooks:read"])).toContain(`${SPACE}/webhooks`);
  });

  it("shows the RBAC screens exactly to the permissions their routes check", () => {
    const none = destinations(NO_FEATURES, []);
    expect(none).not.toContain(`${ORG}/roles`);
    expect(none).not.toContain(`${SPACE}/members`);

    const granted = destinations(NO_FEATURES, ["roles:read", "space-members:read"]);
    expect(granted).toContain(`${ORG}/roles`);
    expect(granted).toContain(`${SPACE}/members`);

    // A guest inviter reaches the members page without reading the roster.
    expect(destinations(NO_FEATURES, ["space-members:invite"])).toContain(`${SPACE}/members`);
  });

  it("drops the team-space entries in a personal space, whatever the grants", () => {
    const shown = destinations(ALL_FEATURES, SPACE_ADMIN, true);
    for (const path of [
      `${SPACE}/general`,
      `${SPACE}/members`,
      `${SPACE}/api-keys`,
      `${SPACE}/end-users/sso`,
      `${SPACE}/end-users`,
    ]) {
      expect(shown).not.toContain(path);
    }
    // Its deletes stay open there, so a row the space holds can always be removed.
    expect(shown).toContain(`${SPACE}/end-users/sign-in-methods`);
    // A webhook pinned to a personal space is accepted (201), so its page stays.
    expect(shown).toContain(`${SPACE}/webhooks`);
  });
});

describe("« Moi ici » entries", () => {
  /** A team-space operator and viewer. */
  const OPERATOR = ["agents:read", "agents:run", "runs:read", "files:read", "schedules:read"];
  const VIEWER = ["agents:read", "runs:read", "files:read", "schedules:read"];
  const meDestinations = (granted: string[], inPersonalSpace = false, features = ALL_FEATURES) =>
    sectionsFor(features, granted, inPersonalSpace, ["me"]).flatMap((section) =>
      section.items.map((item) => item.to),
    );

  it("lists access and apps to every member, whatever their role in the space", () => {
    for (const granted of [[], GUEST, OPERATOR, VIEWER, SPACE_ADMIN]) {
      for (const inPersonalSpace of [false, true]) {
        expect(meDestinations(granted, inPersonalSpace)).toEqual([`${ME}/access`, `${ME}/apps`]);
      }
    }
  });

  it("lists apps while the oidc or the mcp module loads, which fill the page", () => {
    expect(meDestinations([], false, NO_FEATURES)).toEqual([`${ME}/access`]);
    expect(meDestinations([], false, { oidc: true })).toContain(`${ME}/apps`);
    expect(meDestinations([], false, { mcp: true })).toContain(`${ME}/apps`);
  });

  it("lists the caller's model keys only where their route opens", () => {
    expect(meDestinations([])).not.toContain(`${ME}/models`);
    expect(meDestinations(["model-provider-credentials:read"])).toContain(`${ME}/models`);
  });

  it("is its own scope: the organization's index opens on General, the reader's on access", () => {
    const sections = sectionsFor(ALL_FEATURES, GUEST);
    expect(firstSettingsPath(sections, "organization", ADDRESS)).toBe(`${ORG}/general`);
    expect(firstSettingsPath(sections, "me", ADDRESS)).toBe(`${ME}/access`);
  });
});

describe("end users entry", () => {
  const SIGN_IN = `${SPACE}/end-users/sign-in-methods`;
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
      to: `${SPACE}/end-users`,
      tabs: [
        { to: `${SPACE}/end-users`, labelKey: "endUsers.tabAccounts" },
        { to: `${SPACE}/end-users/sso`, labelKey: "spaceSettings.tabOauth" },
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
      `${SPACE}/end-users`,
    ]);
    // No tab reached, no entry.
    expect(endUsers(["space-members:read"])).toBeUndefined();
  });

  it("stays the active entry on each of its tabs, which the breadcrumb ends on", () => {
    const sections = sectionsFor(ALL_FEATURES, SPACE_ADMIN);
    for (const path of [`${SPACE}/end-users`, `${SPACE}/end-users/sso`, SIGN_IN]) {
      expect(activeSettingsItem(sections, path)?.labelKey).toBe("endUsers.title");
    }
    // In a personal space, on its one tab and on a tab the space takes away (the page says
    // it is not there): still the entry, so the tabs left stay in reach.
    const personal = sectionsFor(ALL_FEATURES, SPACE_ADMIN, true);
    for (const path of [SIGN_IN, `${SPACE}/end-users`, `${SPACE}/end-users/sso`]) {
      expect(activeSettingsItem(personal, path)?.tabs?.map((tab) => tab.to)).toEqual([SIGN_IN]);
    }
  });

  it("holds every tab's place while the permissions load", () => {
    expect(settingsTabsAt(`${SPACE}/end-users/sso`)?.map((tab) => tab.pattern)).toEqual([
      "/o/:org/s/:space/settings/end-users",
      "/o/:org/s/:space/settings/end-users/sso",
      "/o/:org/s/:space/settings/end-users/sign-in-methods",
    ]);
    expect(settingsTabsAt(`${SPACE}/members`)).toBeUndefined();
  });
});

describe("settings index", () => {
  it("opens each scope on its own first entry", () => {
    const admin = sectionsFor(ALL_FEATURES, [...GUEST, "space-settings:write", "api-keys:read"]);
    expect(firstSettingsPath(admin, "organization", ADDRESS)).toBe(`${ORG}/general`);
    expect(firstSettingsPath(admin, "workspace", ADDRESS)).toBe(`${SPACE}/general`);
    // The first entry the scope lists, not its General page.
    const reader = sectionsFor(ALL_FEATURES, ["api-keys:read"]);
    expect(firstSettingsPath(reader, "workspace", ADDRESS)).toBe(`${SPACE}/api-keys`);
  });

  it("opens a personal space's settings on the first entry it keeps", () => {
    const personal = sectionsFor(ALL_FEATURES, SPACE_ADMIN, true);
    expect(firstSettingsPath(personal, "workspace", ADDRESS)).toBe(`${SPACE}/webhooks`);
    // Without the webhooks module: the sign-in methods, the end users' one tab left there.
    const noWebhooks = sectionsFor({ ...ALL_FEATURES, webhooks: false }, SPACE_ADMIN, true);
    expect(firstSettingsPath(noWebhooks, "workspace", ADDRESS)).toBe(
      `${SPACE}/end-users/sign-in-methods`,
    );
    // Nothing left: no « Espace de travail » group at all, not an empty one.
    const nothing = sectionsFor(NO_FEATURES, SPACE_ADMIN, true, ["workspace"]);
    expect(nothing).toEqual([]);
  });

  it("stays in its scope when the scope lists nothing: its General page says why", () => {
    const guest = sectionsFor(ALL_FEATURES, GUEST);
    expect(firstSettingsPath(guest, "workspace", ADDRESS)).toBe(`${SPACE}/general`);
    expect(firstSettingsPath([], "organization", ADDRESS)).toBe(`${ORG}/general`);
    expect(firstSettingsPath([], "me", ADDRESS)).toBe(`${ME}/access`);
  });

  it("gives each scope its index as a concrete address", () => {
    expect(settingsIndexOf("organization", ADDRESS)).toBe(ORG);
    expect(settingsIndexOf("me", ADDRESS)).toBe(ME);
    expect(settingsIndexOf("workspace", ADDRESS)).toBe(SPACE);
    expect(settingsIndexOf("account", ACCOUNT_ADDRESS)).toBe("/account");
  });
});

describe("account section (/account)", () => {
  const OWN_ACCOUNT_PAGES = [
    "/account/general",
    "/account/appearance",
    "/account/security",
    "/account/connections",
  ];
  const accountSections = (features: Features) => sectionsFor(features, [], false, ["account"]);

  it("is built for a caller with no organization or space permission", () => {
    const sections = accountSections(NO_FEATURES);
    const account = sections.find((section) => section.scope === "account");
    expect(account?.items.map((item): string => item.to)).toEqual(OWN_ACCOUNT_PAGES);
    expect(firstSettingsPath(sections, "account", ACCOUNT_ADDRESS)).toBe("/account/general");
  });

  it("lists devices and apps only with the oidc module, which issues them", () => {
    expect(destinations(NO_FEATURES, [])).not.toContain("/account/devices");
    expect(destinations(ALL_FEATURES, [])).toContain("/account/devices");
  });
});

describe("active settings entry", () => {
  const sections = sectionsFor(ALL_FEATURES, GUEST);

  it("names the entry of the page shown, nested URLs included, in every scope", () => {
    expect(activeSettingsItem(sections, `${ORG}/general`)?.to).toBe(`${ORG}/general`);
    expect(activeSettingsItem(sections, "/account/security")?.to).toBe("/account/security");
    expect(activeSettingsItem(sections, "/account/security/x")?.to).toBe("/account/security");
    expect(activeSettingsItem(sections, `${ME}/access`)?.to).toBe(`${ME}/access`);
  });

  it("names none on a URL the rail does not list", () => {
    // A guest on the members page: the page is refused and the entry hidden.
    expect(activeSettingsItem(sections, `${ORG}/members`)).toBeUndefined();
    expect(activeSettingsItem(sections, `${ORG}/unknown`)).toBeUndefined();
    expect(activeSettingsItem(sections, "/account/generalx")).toBeUndefined();
  });
});

describe("index URLs", () => {
  it("gives each page the index of its own scope, which the breadcrumb root links to", () => {
    expect(SETTINGS_INDEX[settingsScopeFromPath(`${ORG}/models`)!]).toBe("/o/:org/settings");
    expect(SETTINGS_INDEX[settingsScopeFromPath(`${ME}/models`)!]).toBe("/o/:org/me");
    expect(SETTINGS_INDEX[settingsScopeFromPath(`${SPACE}/webhooks/wh_1`)!]).toBe(
      "/o/:org/s/:space/settings",
    );
    expect(SETTINGS_INDEX[settingsScopeFromPath("/account/security")!]).toBe("/account");
  });
});

describe("settings scope", () => {
  it("reads the scope off the URL, segment by segment", () => {
    expect(settingsScopeFromPath(`${ORG}/models`)).toBe("organization");
    expect(settingsScopeFromPath(`${ME}/models`)).toBe("me");
    expect(settingsScopeFromPath(`${SPACE}/end-users`)).toBe("workspace");
    expect(settingsScopeFromPath("/o/acme/s/all/settings/general")).toBe("workspace");
    expect(settingsScopeFromPath("/account/security")).toBe("account");
    expect(settingsScopeFromPath("/account")).toBe("account");
    expect(settingsScopeFromPath("/o/acme/catalogue/agent")).toBeUndefined();
    expect(settingsScopeFromPath("/o/acme/settingsx")).toBeUndefined();
  });

  it("remounts the content only when its own scope changes", () => {
    expect(settingsContentKey(`${ORG}/models`, "org-a", "ws-a")).toBe("organization:org-a");
    expect(settingsContentKey(`${ORG}/models`, "org-a", "ws-b")).toBe("organization:org-a");
    expect(settingsContentKey(`${SPACE}/end-users`, "org-a", "ws-a")).toBe("workspace:org-a:ws-a");
    expect(settingsContentKey(`${SPACE}/end-users`, "org-a", "ws-b")).toBe("workspace:org-a:ws-b");
    expect(settingsContentKey(`${ME}/models`, "org-a", "ws-a")).toBe("me:org-a");
    expect(settingsContentKey("/account/models", "org-a", "ws-a")).toBe("account:org-a");
  });
});
