// SPDX-License-Identifier: Apache-2.0

/** The space settings' pages the sidebar's entry offers (`NavSpaceSettings`). */
import { useLocation } from "react-router";
import type { SettingsScope } from "../lib/route-access";
import { isSpaceEnterable } from "../lib/space-lists";
import {
  activeSettingsItem,
  addressOf,
  visibleSettingsSections,
  type SettingsNavItem,
} from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
import { useCanReach } from "./use-can-reach";
import { useOrgSlug } from "./use-scope";
import { useSpaces } from "./use-spaces";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

type Space = NonNullable<ReturnType<typeof useSpaces>["data"]>[number];

/** The working space's settings pages the caller reaches, in the pane's order, and the one on screen. */
export function useSpaceSettingsPages(): { items: SettingsNavItem[]; current?: SettingsNavItem } {
  const { pathname } = useLocation();
  const sections = useSettingsSections(SCOPES);
  return { items: sections[0]?.items ?? [], current: activeSettingsItem(sections, pathname) };
}

/**
 * The spaces whose settings the caller reaches, each with its pages judged by that space's grants
 * (`useCanReach` on an address naming it), ordered and filtered as the switcher lists them: the
 * personal space first, a space that cannot be entered left out.
 */
export function useSpacesSettingsPages(): { space: Space; items: SettingsNavItem[] }[] {
  const { data: spaces } = useSpaces();
  const canReach = useCanReach();
  const org = useOrgSlug() ?? undefined;
  return (spaces ?? [])
    .filter(isSpaceEnterable)
    .sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)))
    .map((space) => {
      const scope = { org, space: space.id };
      const sections = visibleSettingsSections(SCOPES, scope, (pattern) =>
        canReach(addressOf(pattern, scope)),
      );
      return { space, items: sections[0]?.items ?? [] };
    })
    .filter(({ items }) => items.length > 0);
}
