// SPDX-License-Identifier: Apache-2.0

/** The space settings' pages the sidebar's entry offers (`NavSpaceSettings`). */
import { useLocation } from "react-router";
import type { SettingsScope } from "../lib/route-access";
import { isSpaceEnterable, personalFirst } from "../lib/space-lists";
import {
  activeSettingsItem,
  addressOf,
  settingsIndexOf,
  visibleSettingsSections,
  type SettingsNavItem,
} from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
import { useCanReach } from "./use-can-reach";
import { useOrgPath, useOrgSlug } from "./use-scope";
import { useSpaces } from "./use-spaces";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

type Space = NonNullable<ReturnType<typeof useSpaces>["data"]>[number];

/** The working space's settings pages the caller reaches, in the pane's order, and the one on screen. */
export function useWorkingSpaceSettingsPages(): {
  items: SettingsNavItem[];
  current?: SettingsNavItem;
} {
  const { pathname } = useLocation();
  const sections = useSettingsSections(SCOPES);
  return { items: sections[0]?.items ?? [], current: activeSettingsItem(sections, pathname) };
}

/**
 * The « Tous les espaces » menu: each enterable space, personal first, with the pages its own grants
 * reach (`useCanReach` on an address naming it); then the organization's spaces page if reached.
 */
export function useAllSpacesSettingsMenu(): {
  spaces: { space: Space; index: string; items: SettingsNavItem[] }[];
  orgSpacesHref?: string;
} {
  const { data } = useSpaces();
  const canReach = useCanReach();
  const orgPath = useOrgPath();
  const org = useOrgSlug() ?? undefined;
  const spaces = (data ?? [])
    .filter(isSpaceEnterable)
    .sort(personalFirst)
    .map((space) => {
      const scope = { org, space: space.id };
      const sections = visibleSettingsSections(SCOPES, scope, (pattern) =>
        canReach(addressOf(pattern, scope)),
      );
      return { space, index: settingsIndexOf("workspace", scope), items: sections[0]?.items ?? [] };
    })
    .filter(({ items }) => items.length > 0);
  const orgSpacesHref = canReach("/o/:org/settings/spaces")
    ? orgPath("settings/spaces")
    : undefined;
  return { spaces, orgSpacesHref };
}
