// SPDX-License-Identifier: Apache-2.0

/**
 * The two dialogs the settings scopes open in: Settings holds what the caller
 * administers (organization, workspace), Preferences what is their own
 * (account). One shell draws both; each lists only its own scopes.
 */
import { Settings, UserCog, type LucideIcon } from "lucide-react";
import {
  isSettingsPath,
  isUnder,
  settingsScopeFromPath,
  type RoutePath,
  type SettingsScope,
} from "./route-access";

export type SettingsSurface = "settings" | "preferences";

const SURFACE_OF_SCOPE: Record<SettingsScope, SettingsSurface> = {
  organization: "settings",
  workspace: "settings",
  account: "preferences",
};

/** Each dialog's name (its title, its rail's header, its breadcrumb's root) and icon. */
export const SETTINGS_SURFACES: Record<SettingsSurface, { titleKey: string; icon: LucideIcon }> = {
  settings: { titleKey: "common:nav.settings", icon: Settings },
  preferences: { titleKey: "common:userMenu.preferences", icon: UserCog },
};

/** Each scope's name: the title of its group in the rail. */
export const SCOPE_LABEL_KEYS: Record<SettingsScope, string> = {
  organization: "source.org",
  workspace: "workspaceSettings.sectionGeneral",
  account: "preferences.sectionAccount",
};

/** The rails' groups, as they stand before the caller's permissions say which entries exist. */
export const SETTINGS_RAIL_PLACEHOLDER: { scope: SettingsScope; labelKey: string; rows: number }[] =
  [
    { scope: "organization", labelKey: SCOPE_LABEL_KEYS.organization, rows: 6 },
    { scope: "workspace", labelKey: SCOPE_LABEL_KEYS.workspace, rows: 5 },
    { scope: "account", labelKey: SCOPE_LABEL_KEYS.account, rows: 5 },
  ];

export interface SettingsTab {
  to: RoutePath;
  labelKey: string;
}

/**
 * The rail's entries split into tabs, by the entry's address: each tab is a
 * route of its own, gated by its own access, and the entry stands for all of
 * them. Every tab is listed here; which ones a caller reaches is the rail's to say.
 */
export const SETTINGS_TABS = {
  "/workspace-settings/end-users": [
    { to: "/workspace-settings/end-users", labelKey: "endUsers.tabAccounts" },
    { to: "/workspace-settings/end-users/sso", labelKey: "spaceSettings.tabOauth" },
    { to: "/workspace-settings/end-users/sign-in-methods", labelKey: "spaceAuth.tabTitle" },
  ],
} as const satisfies Partial<Record<RoutePath, readonly SettingsTab[]>>;

/** The tabs of the entry a URL lies under, all of them; `undefined` outside an entry with tabs. */
export function settingsTabsAt(pathname: string): readonly SettingsTab[] | undefined {
  return Object.entries(SETTINGS_TABS).find(([entry]) => isUnder(pathname, entry))?.[1];
}

export const surfaceOfScope = (scope: SettingsScope): SettingsSurface => SURFACE_OF_SCOPE[scope];

/** The dialog a URL opens; `undefined` outside the settings scopes. */
export function settingsSurfaceFromPath(pathname: string): SettingsSurface | undefined {
  return isSettingsPath(pathname) ? surfaceOfScope(settingsScopeFromPath(pathname)) : undefined;
}

/** What a dialog lists, out of anything grouped by scope (its rail's sections, their placeholders). */
export function inSurface<T extends { scope: SettingsScope }>(
  groups: readonly T[],
  surface: SettingsSurface,
): T[] {
  return groups.filter((group) => surfaceOfScope(group.scope) === surface);
}
