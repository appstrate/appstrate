// SPDX-License-Identifier: Apache-2.0

/**
 * The space's settings, pages of the Work shell. No rail: the shared settings pane, in Work's
 * column, carries their entries itself, as a row of tabs under its title.
 */
import { Navigate } from "react-router";
import { SettingsSkeleton } from "../../components/loading-skeletons";
import { usePermissions } from "../../hooks/use-permissions";
import type { SettingsScope } from "../../lib/route-access";
import { firstSettingsPath } from "./navigation";
import { SettingsPane } from "./layout";
import { useSettingsSections } from "./use-settings-sections";
import { useSettingsAddress } from "./use-settings-shell";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

export function SpaceSettingsLayout() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  return <SettingsPane scopes={SCOPES} sections={sections} ready={ready} />;
}

/**
 * The space's settings index: the first entry this caller reaches, on every width (the page's row
 * of tabs lists the others).
 */
export function SpaceSettingsIndexRedirect() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  const { scope: address } = useSettingsAddress();
  // Until the permissions load every entry reads as refused.
  if (!ready) return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, "workspace", address)} replace />;
}
