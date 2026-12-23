// SPDX-License-Identifier: Apache-2.0

/** The profile menu's section about the organization of the address (`NavUser`). */
import { Building, LibraryBig } from "lucide-react";
import type { RoutePath, SettingsScope } from "../lib/route-access";
import type { SettingsNavItem } from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
import { useCanReach } from "./use-can-reach";
import { useOrg } from "./use-org";
import { useOrgPath } from "./use-scope";

const SCOPES = ["me"] as const satisfies readonly SettingsScope[];

/** The pages of « Moi ici » the section offers; the others are read in the settings' rail. */
const MY_PAGES: readonly RoutePath[] = ["/o/:org/me/access", "/o/:org/me/apps"];

type OrganizationMenuItem = Pick<SettingsNavItem, "to" | "icon" | "labelKey">;

/**
 * The organization's name, then the entries whose page the caller reaches; `null` where the address
 * names no organization of theirs. `labelKey` reads in the `settings` namespace, as the rail's do.
 */
export function useOrganizationMenu(): { name: string; items: OrganizationMenuItem[] } | null {
  const { currentOrg } = useOrg();
  const canReach = useCanReach();
  const orgPath = useOrgPath();
  const [me] = useSettingsSections(SCOPES);
  if (!currentOrg) return null;
  const items: OrganizationMenuItem[] = (me?.items ?? []).filter(({ pattern }) =>
    MY_PAGES.includes(pattern),
  );
  if (canReach("/o/:org/catalogue")) {
    items.push({ to: orgPath("catalogue"), icon: LibraryBig, labelKey: "common:nav.catalogue" });
  }
  if (canReach("/o/:org/settings")) {
    items.push({ to: orgPath("settings"), icon: Building, labelKey: "common:nav.settings" });
  }
  return { name: currentOrg.name, items };
}
