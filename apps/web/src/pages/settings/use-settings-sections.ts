// SPDX-License-Identifier: Apache-2.0

/**
 * What a settings rail holds for THIS caller. The rail and the index redirect both read it, so a
 * shell never opens on a page its own menu does not list.
 */
import { useCanReach } from "../../hooks/use-can-reach";
import type { SettingsScope } from "../../lib/route-access";
import { visibleSettingsSections, type SettingsNavSection } from "./navigation";
import { useSettingsAddress } from "./use-settings-shell";

export function useSettingsSections(scopes: readonly SettingsScope[]): SettingsNavSection[] {
  const canReach = useCanReach();
  return visibleSettingsSections(scopes, useSettingsAddress().scope, canReach);
}
