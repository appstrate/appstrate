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
import {
  SCOPE_LABEL_KEYS,
  SETTINGS_TABS,
  settingsTabsAt,
  type SettingsTab,
} from "../../lib/settings-surface";
import { MY_ACCESS_PATH } from "../../lib/role-refusal";

export interface UnifiedSettingsNavItem {
  /** Where the entry opens: its page, or the first of its tabs the caller reaches. */
  to: RoutePath;
  icon: LucideIcon;
  labelKey: string;
  /** An entry split into tabs (`SETTINGS_TABS`): those the caller reaches, never none. */
  tabs?: readonly SettingsTab[];
}

export interface UnifiedSettingsSection {
  scope: SettingsScope;
  labelKey: string;
  items: UnifiedSettingsNavItem[];
}

/**
 * The rail as drawn: entries whose route `RouteGate` refuses (feature, team
 * space, permission) are gone, empty sections too. An entry with tabs stays
 * while one of its tabs is reachable, and lists only those.
 */
export function visibleSettingsSections(
  canReach: (path: RoutePath) => boolean,
): UnifiedSettingsSection[] {
  const entry = (
    to: RoutePath,
    icon: LucideIcon,
    labelKey: string,
  ): UnifiedSettingsNavItem | null => (canReach(to) ? { to, icon, labelKey } : null);
  const tabbed = (
    path: keyof typeof SETTINGS_TABS,
    icon: LucideIcon,
    labelKey: string,
  ): UnifiedSettingsNavItem | null => {
    const tabs = SETTINGS_TABS[path].filter((tab) => canReach(tab.to));
    return tabs[0] ? { to: tabs[0].to, icon, labelKey, tabs } : null;
  };
  const sections: {
    scope: SettingsScope;
    labelKey: string;
    items: (UnifiedSettingsNavItem | null)[];
  }[] = [
    {
      scope: "organization",
      labelKey: SCOPE_LABEL_KEYS.organization,
      items: [
        entry("/org-settings/general", Building, "orgSettings.tabGeneral"),
        entry("/org-settings/members", Users, "orgSettings.tabMembers"),
        entry("/org-settings/roles", ShieldCheck, "roles.tabTitle"),
        entry("/org-settings/spaces", LayoutGrid, "common:switcher.workspacesColumn"),
        entry("/org-settings/models", BrainCircuit, "providers.col.models"),
        entry("/org-settings/proxies", Globe, "proxies.tabTitle"),
        entry("/org-settings/oauth", KeyRound, "orgSettings.tabOauth"),
        entry("/org-settings/access-grants", Laptop, "orgSettings.tabAccessGrants"),
        entry("/org-settings/billing", CreditCard, "billing.tabTitle"),
        // Every member's own role in the organization and its spaces: last, so the scope's index
        // still opens on the first page the caller administers.
        entry(MY_ACCESS_PATH, IdCard, "myAccess.tabTitle"),
      ],
    },
    {
      scope: "workspace",
      labelKey: SCOPE_LABEL_KEYS.workspace,
      items: [
        entry("/workspace-settings/general", Settings, "orgSettings.tabGeneral"),
        entry("/workspace-settings/members", Users, "spaceMembers.tabTitle"),
        entry("/workspace-settings/api-keys", KeyRound, "orgSettings.tabApiKeys"),
        entry("/workspace-settings/webhooks", Webhook, "webhooks.pageTitle"),
        // The people who sign in to the space's applications without being members of the
        // organization: their accounts, OAuth clients and sign-in methods, one tab each.
        tabbed("/workspace-settings/end-users", UserRound, "endUsers.title"),
      ],
    },
    {
      scope: "account",
      labelKey: SCOPE_LABEL_KEYS.account,
      items: [
        entry("/preferences/general", User, "orgSettings.tabGeneral"),
        entry("/preferences/appearance", Palette, "preferences.tabAppearance"),
        entry("/preferences/security", Shield, "preferences.tabSecurity"),
        entry("/preferences/devices", Laptop, "preferences.tabDevices"),
        entry("/preferences/connections", Plug, "connections.myConnections"),
        entry("/preferences/mcp-access", Blocks, "orgSettings.tabMcpAccess"),
        entry("/preferences/models", KeyRound, "preferences.tabModels"),
      ],
    },
  ];
  return sections
    .map((section) => ({ ...section, items: section.items.filter((item) => item !== null) }))
    .filter((section) => section.items.length > 0);
}

/**
 * Whether a settings URL is the entry's page or lies below it. An entry with tabs covers
 * every tab it declares, reached or not: on a tab this space or role takes away, the entry
 * stays active and draws the tabs left, while the page says why this one is not there.
 */
const covers = (item: UnifiedSettingsNavItem, pathname: string) =>
  item.tabs
    ? settingsTabsAt(pathname)?.some((tab) => tab.to === item.tabs?.[0]?.to) === true
    : isUnder(pathname, item.to);

/** The rail's section holding a settings URL; `undefined` when the rail lists none. */
export function activeSettingsSection(
  sections: UnifiedSettingsSection[],
  pathname: string,
): UnifiedSettingsSection | undefined {
  return sections.find((section) => section.items.some((item) => covers(item, pathname)));
}

/**
 * Where a scope's index opens: the first entry the rail lists in that scope,
 * else the scope's General page, whose gate says why it is refused.
 */
export function firstSettingsPath(
  sections: UnifiedSettingsSection[],
  scope: SettingsScope,
): RoutePath {
  return (
    sections.find((section) => section.scope === scope)?.items[0]?.to ??
    (`${SETTINGS_INDEX[scope]}/general` as const)
  );
}

/** The entry a settings URL belongs to, nested URLs included; `undefined` when the rail lists none. */
export function activeSettingsItem(
  sections: UnifiedSettingsSection[],
  pathname: string,
): UnifiedSettingsNavItem | undefined {
  return activeSettingsSection(sections, pathname)?.items.find((item) => covers(item, pathname));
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
