// SPDX-License-Identifier: Apache-2.0

/** What the settings rails share: group titles, placeholders, tabs, and the trail's first entry. */
import type { PackageType } from "@appstrate/core/validation";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";
import { routeOf } from "./route-match";
import type { RoutePath, SettingsScope } from "./route-access";

/** The scopes a rail lists; a space's settings carry their entries as tabs instead. */
export type RailScope = Exclude<SettingsScope, "workspace">;

export const SCOPE_LABEL_KEYS: Record<RailScope, string> = {
  organization: "unifiedSettings.orgSettings",
  me: "unifiedSettings.hereGroup",
  account: "account.sectionAccount",
};

/** The trail's first entry, per scope: the scope's index. */
const SETTINGS_TRAIL_ROOT_KEY: Record<SettingsScope, string> = {
  organization: "common:nav.settings",
  me: "settings:unifiedSettings.hereGroup",
  account: "common:userMenu.account",
  workspace: "settings:workspaceSettings.title",
};

/** The trail's first entry: the scope's index, at `href`. */
export function settingsTrailRoot(
  label: (key: string) => string,
  scope: SettingsScope,
  href: string,
): BreadcrumbEntry {
  return { label: label(SETTINGS_TRAIL_ROOT_KEY[scope]), href };
}

/** A settings entry's trail: its scope's index, then the entry (`sectionKey`). */
export function settingsTrail(
  label: (key: string) => string,
  scope: SettingsScope | undefined,
  index: (scope: SettingsScope) => string,
  sectionKey: string,
): BreadcrumbEntry[] {
  const root = scope ? [settingsTrailRoot(label, scope, index(scope))] : [];
  return [...root, { label: label(sectionKey) }];
}

export const CATALOGUE_KIND_TITLE_KEY: Record<PackageType, string> = {
  agent: "packages.type.agents",
  skill: "packages.type.skills",
  integration: "packages.type.integrations",
};

/** The rows a rail's group holds before its entries are known. */
export const SETTINGS_RAIL_ROWS: Record<RailScope, number> = {
  organization: 5,
  me: 4,
  account: 5,
};

export interface SettingsTab {
  pattern: RoutePath;
  labelKey: string;
}

/** A space settings entry split in tabs, each a route gated by its own access. */
export const SETTINGS_TABS = {
  "/o/:org/s/:space/settings/end-users": [
    { pattern: "/o/:org/s/:space/settings/end-users", labelKey: "endUsers.tabAccounts" },
    { pattern: "/o/:org/s/:space/settings/end-users/sso", labelKey: "spaceSettings.tabOauth" },
    {
      pattern: "/o/:org/s/:space/settings/end-users/sign-in-methods",
      labelKey: "spaceAuth.tabTitle",
    },
  ],
} as const satisfies Partial<
  Record<Extract<RoutePath, `/o/:org/s/:space/settings/${string}`>, readonly SettingsTab[]>
>;

/** The tabs of the entry a URL lies under, all of them; `undefined` outside an entry with tabs. */
export function settingsTabsAt(pathname: string): readonly SettingsTab[] | undefined {
  const route = routeOf(pathname);
  return Object.values(SETTINGS_TABS).find((tabs) =>
    tabs.some((tab: SettingsTab) => tab.pattern === route),
  );
}
