// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import {
  AppWindow,
  Blocks,
  BrainCircuit,
  Building,
  CreditCard,
  Globe,
  KeyRound,
  Laptop,
  LayoutGrid,
  LogIn,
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

export interface UnifiedSettingsNavItem {
  to: RoutePath;
  icon: LucideIcon;
  labelKey: string;
}

export interface UnifiedSettingsSection {
  scope: SettingsScope;
  labelKey: string;
  items: UnifiedSettingsNavItem[];
}

/** Each scope's own name: the title of the group that holds its context selector. */
export const SCOPE_LABEL_KEYS: Record<SettingsScope, string> = {
  organization: "source.org",
  workspace: "workspaceSettings.sectionGeneral",
  account: "preferences.sectionAccount",
};

/**
 * The rail as drawn: entries whose route `RouteGate` refuses (feature, team
 * space, permission) are gone, empty sections too.
 */
export function visibleSettingsSections(
  canReach: (path: RoutePath) => boolean,
): UnifiedSettingsSection[] {
  const entry = (
    to: RoutePath,
    icon: LucideIcon,
    labelKey: string,
  ): UnifiedSettingsNavItem | null => (canReach(to) ? { to, icon, labelKey } : null);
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
      ],
    },
    // The people who sign in to the space's applications without being members
    // of the organization: kept apart from the team so no entry reads as the
    // organization's own sign-in.
    {
      scope: "workspace",
      labelKey: "workspaceSettings.sectionEndUsers",
      items: [
        entry("/workspace-settings/end-users", UserRound, "endUsers.pageTitle"),
        entry("/workspace-settings/oauth", AppWindow, "spaceSettings.tabOauth"),
        entry("/workspace-settings/auth", LogIn, "spaceAuth.navTitle"),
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
 * Where a scope's context selector goes for the group at `index`: `"group"`
 * when the group opens its scope under the scope's own name, `"heading"` when
 * it opens the scope under another name (the scope's named group is empty for
 * this caller) so the selector needs the scope's name above it, else `null`.
 */
export function scopeSelectorPlacement(
  groups: readonly { scope: SettingsScope; labelKey: string }[],
  index: number,
): "group" | "heading" | null {
  const group = groups[index]!;
  if (groups.findIndex((other) => other.scope === group.scope) !== index) return null;
  return group.labelKey === SCOPE_LABEL_KEYS[group.scope] ? "group" : "heading";
}

/** The rail's section holding a settings URL; `undefined` when the rail lists none. */
export function activeSettingsSection(
  sections: UnifiedSettingsSection[],
  pathname: string,
): UnifiedSettingsSection | undefined {
  return sections.find((section) => section.items.some((item) => isUnder(pathname, item.to)));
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
  return sections.flatMap((section) => section.items).find((item) => isUnder(pathname, item.to));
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
