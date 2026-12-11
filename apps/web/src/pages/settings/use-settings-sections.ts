// SPDX-License-Identifier: Apache-2.0

/**
 * What a settings rail holds for THIS caller. The rail and the index redirect both read it, so a
 * frame never opens on a page its own menu does not list.
 */
import { useCanReach } from "../../hooks/use-can-reach";
import { useOrgSlug, useStudioSpace } from "../../hooks/use-scope";
import type { SettingsScope } from "../../lib/route-access";
import { visibleSettingsSections, type SettingsNavSection } from "./navigation";

export function useSettingsSections(scopes: readonly SettingsScope[]): SettingsNavSection[] {
  const canReach = useCanReach();
  const org = useOrgSlug() ?? undefined;
  const space = useStudioSpace() ?? undefined;
  return visibleSettingsSections(scopes, { org, space }, canReach);
}
