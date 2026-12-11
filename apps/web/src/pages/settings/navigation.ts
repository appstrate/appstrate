// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import {
  Blocks,
  BrainCircuit,
  Building,
  CreditCard,
  Globe,
  IdCard,
  KeyRound,
  Laptop,
  LayoutGrid,
  Palette,
  Plug,
  Settings,
  Shield,
  ShieldCheck,
  User,
  UserRound,
  Users,
  Webhook,
} from "lucide-react";
import {
  isUnder,
  SETTINGS_INDEX,
  settingsScopeFromPath,
  type RoutePath,
  type SettingsScope,
} from "../../lib/route-access";
import { SCOPE_LABEL_KEYS, SETTINGS_TABS, settingsTabsAt } from "../../lib/settings-surface";

/** What a pattern's `:org` and `:space` segments are filled with. */
export interface SettingsAddressScope {
  /** Absent in the Account frame, whose addresses name no organization. */
  org?: string;
  /** The Studio's space segment; only the `workspace` scope has one. */
  space?: string;
}

/** A route pattern of this scope, as a concrete address. */
export function addressOf(pattern: RoutePath, scope: SettingsAddressScope): string {
  return pattern.replace(":org", scope.org ?? "").replace(":space", scope.space ?? "");
}

export interface SettingsNavTab {
  to: string;
  pattern: RoutePath;
  labelKey: string;
}

export interface SettingsNavItem {
  /** Where the entry opens: its page, or the first of its tabs the caller reaches. */
  to: string;
  pattern: RoutePath;
  icon: LucideIcon;
  labelKey: string;
  /** An entry split into tabs (`SETTINGS_TABS`): those the caller reaches, never none. */
  tabs?: readonly SettingsNavTab[];
}

export interface SettingsNavSection {
  scope: SettingsScope;
  labelKey: string;
  items: SettingsNavItem[];
}

type EntryDef = readonly [pattern: RoutePath, icon: LucideIcon, labelKey: string];

/** The rail's entries of each scope, in the order the rail lists them. */
const ENTRIES: Record<SettingsScope, readonly EntryDef[]> = {
  organization: [
    ["/o/:org/settings/general", Building, "orgSettings.tabGeneral"],
    ["/o/:org/settings/members", Users, "orgSettings.tabMembers"],
    ["/o/:org/settings/roles", ShieldCheck, "roles.tabTitle"],
    ["/o/:org/settings/spaces", LayoutGrid, "common:switcher.workspacesColumn"],
    ["/o/:org/settings/models", BrainCircuit, "providers.col.models"],
    ["/o/:org/settings/proxies", Globe, "proxies.tabTitle"],
    ["/o/:org/settings/oauth", KeyRound, "orgSettings.tabOauth"],
    ["/o/:org/settings/access-grants", Laptop, "orgSettings.tabAccessGrants"],
    ["/o/:org/settings/billing", CreditCard, "billing.tabTitle"],
  ],
  // What concerns the reader in this organization; open to every member, its first entry too.
  me: [
    ["/o/:org/me/access", IdCard, "myAccess.tabTitle"],
    ["/o/:org/me/connections", Plug, "connections.myConnections"],
    ["/o/:org/me/mcp-access", Blocks, "orgSettings.tabMcpAccess"],
    ["/o/:org/me/models", KeyRound, "preferences.tabModels"],
  ],
  workspace: [
    ["/o/:org/s/:space/settings/general", Settings, "orgSettings.tabGeneral"],
    ["/o/:org/s/:space/settings/members", Users, "spaceMembers.tabTitle"],
    ["/o/:org/s/:space/settings/api-keys", KeyRound, "orgSettings.tabApiKeys"],
    ["/o/:org/s/:space/settings/webhooks", Webhook, "webhooks.pageTitle"],
    // The people who sign in to the space's applications without being members of the
    // organization: their accounts, OAuth clients and sign-in methods, one tab each.
    ["/o/:org/s/:space/settings/end-users", UserRound, "endUsers.title"],
  ],
  account: [
    ["/account/general", User, "orgSettings.tabGeneral"],
    ["/account/appearance", Palette, "preferences.tabAppearance"],
    ["/account/security", Shield, "preferences.tabSecurity"],
    ["/account/devices", Laptop, "preferences.tabDevices"],
  ],
};

/** The page a scope's index opens when the rail lists none of its entries: the one whose gate says why. */
const FALLBACK_ENTRY: Record<SettingsScope, RoutePath> = {
  organization: "/o/:org/settings/general",
  me: "/o/:org/me/access",
  workspace: "/o/:org/s/:space/settings/general",
  account: "/account/general",
};

/**
 * The rail as drawn for `scopes`: entries whose route `RouteGate` refuses (feature, team space,
 * permission) are gone, empty sections too. An entry with tabs stays while one of its tabs is
 * reachable, and lists only those.
 */
export function visibleSettingsSections(
  scopes: readonly SettingsScope[],
  address: SettingsAddressScope,
  canReach: (path: RoutePath) => boolean,
): SettingsNavSection[] {
  const itemOf = ([pattern, icon, labelKey]: EntryDef): SettingsNavItem | null => {
    if (pattern in SETTINGS_TABS) {
      const tabs = SETTINGS_TABS[pattern as keyof typeof SETTINGS_TABS]
        .filter((tab) => canReach(tab.pattern))
        .map((tab) => ({ ...tab, to: addressOf(tab.pattern, address) }));
      return tabs[0] ? { to: tabs[0].to, pattern: tabs[0].pattern, icon, labelKey, tabs } : null;
    }
    return canReach(pattern) ? { to: addressOf(pattern, address), pattern, icon, labelKey } : null;
  };
  return scopes
    .map((scope) => ({
      scope,
      labelKey: SCOPE_LABEL_KEYS[scope],
      items: ENTRIES[scope].map(itemOf).filter((item) => item !== null),
    }))
    .filter((section) => section.items.length > 0);
}

/**
 * Whether a settings URL is the entry's page or lies below it. An entry with tabs covers
 * every tab it declares, reached or not: on a tab this space or role takes away, the entry
 * stays active and draws the tabs left, while the page says why this one is not there.
 */
const covers = (item: SettingsNavItem, pathname: string) =>
  item.tabs
    ? settingsTabsAt(pathname)?.some((tab) => tab.pattern === item.tabs?.[0]?.pattern) === true
    : isUnder(pathname, item.to);

/** The entry a settings URL belongs to, nested URLs included; `undefined` when the rail lists none. */
export function activeSettingsItem(
  sections: SettingsNavSection[],
  pathname: string,
): SettingsNavItem | undefined {
  for (const section of sections) {
    const item = section.items.find((entry) => covers(entry, pathname));
    if (item) return item;
  }
  return undefined;
}

/**
 * Where a scope's index opens: the first entry the rail lists in that scope, else the scope's
 * first page, whose gate says why it is refused.
 */
export function firstSettingsPath(
  sections: SettingsNavSection[],
  scope: SettingsScope,
  address: SettingsAddressScope,
): string {
  return (
    sections.find((section) => section.scope === scope)?.items[0]?.to ??
    addressOf(FALLBACK_ENTRY[scope], address)
  );
}

/** A scope's index as a concrete address (the phone's list of sections). */
export function settingsIndexOf(scope: SettingsScope, address: SettingsAddressScope): string {
  return addressOf(SETTINGS_INDEX[scope], address);
}

/** Keys the content outlet: a context switch remounts the page instead of flashing the previous scope's data. */
export function settingsContentKey(
  pathname: string,
  organizationId: string | null,
  workspaceId: string | null,
): string {
  const scope = settingsScopeFromPath(pathname);
  const organization = organizationId ?? "none";
  return scope === "workspace"
    ? `workspace:${organization}:${workspaceId ?? "none"}`
    : `${scope}:${organization}`;
}
