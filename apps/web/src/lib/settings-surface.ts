// SPDX-License-Identifier: Apache-2.0

/**
 * What the settings rails share: each scope's group title, the rows a group holds before the
 * caller's permissions say which entries exist, the entries split into tabs, and the first entry
 * of a settings page's trail. The scopes are drawn by two shells: the Organization shell
 * (organization, me) and the Account shell (account); the space's (workspace) are the Studio
 * sidebar's group, in the Work shell.
 */
import type { PackageType } from "@appstrate/core/validation";
import { routeOf } from "./route-match";
import type { RoutePath, SettingsScope } from "./route-access";

/** Each scope's name: the title of its group in the rail. */
export const SCOPE_LABEL_KEYS: Record<SettingsScope, string> = {
  organization: "unifiedSettings.orgSettings",
  me: "unifiedSettings.hereGroup",
  workspace: "workspaceSettings.sectionGeneral",
  account: "account.sectionAccount",
};

/**
 * The first entry of a settings page's trail, per scope (« Paramètres › Utilisateurs », « Moi ici ›
 * Mon accès », « Compte › Sécurité »): the scope's index, where a phone lists its sections. The
 * space's settings are the Work sidebar's group, whose trail is the entry alone.
 */
export const SETTINGS_TRAIL_ROOT_KEY: Record<SettingsScope, string | null> = {
  organization: "common:nav.settings",
  me: "settings:unifiedSettings.hereGroup",
  account: "common:userMenu.account",
  workspace: null,
};

/** The title of each catalogue kind: its row in the Organization shell's rail, its page's heading. */
export const CATALOGUE_KIND_TITLE_KEY: Record<PackageType, string> = {
  agent: "packages.type.agents",
  skill: "packages.type.skills",
  integration: "packages.type.integrations",
};

/** A group as it stands before the caller's permissions say which entries exist. */
export interface RailPlaceholder {
  scope: SettingsScope;
  labelKey: string;
  rows: number;
}

/** The rails' groups of each scope, in the order a shell draws them. */
export const SETTINGS_RAIL_PLACEHOLDER: Record<SettingsScope, RailPlaceholder> = {
  organization: { scope: "organization", labelKey: SCOPE_LABEL_KEYS.organization, rows: 6 },
  me: { scope: "me", labelKey: SCOPE_LABEL_KEYS.me, rows: 3 },
  workspace: { scope: "workspace", labelKey: SCOPE_LABEL_KEYS.workspace, rows: 5 },
  account: { scope: "account", labelKey: SCOPE_LABEL_KEYS.account, rows: 5 },
};

export interface SettingsTab {
  /** The route of the tab, as `ROUTE_ACCESS` declares it. */
  pattern: RoutePath;
  labelKey: string;
}

/**
 * The rail's entries split into tabs, by the entry's route: each tab is a route of its own,
 * gated by its own access, and the entry stands for all of them. Every tab is listed here; which
 * ones a caller reaches is the rail's to say.
 */
export const SETTINGS_TABS = {
  "/o/:org/s/:space/settings/end-users": [
    { pattern: "/o/:org/s/:space/settings/end-users", labelKey: "endUsers.tabAccounts" },
    { pattern: "/o/:org/s/:space/settings/end-users/sso", labelKey: "spaceSettings.tabOauth" },
    {
      pattern: "/o/:org/s/:space/settings/end-users/sign-in-methods",
      labelKey: "spaceAuth.tabTitle",
    },
  ],
} as const satisfies Partial<Record<RoutePath, readonly SettingsTab[]>>;

/** The tabs of the entry a URL lies under, all of them; `undefined` outside an entry with tabs. */
export function settingsTabsAt(pathname: string): readonly SettingsTab[] | undefined {
  const route = routeOf(pathname);
  return Object.values(SETTINGS_TABS).find((tabs) =>
    tabs.some((tab: SettingsTab) => tab.pattern === route),
  );
}
