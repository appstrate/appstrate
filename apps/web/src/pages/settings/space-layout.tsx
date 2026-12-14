// SPDX-License-Identifier: Apache-2.0

/**
 * The space's settings, pages of the Work shell. Their entries are the Studio sidebar's « Espace
 * de travail » group (`NavOrg`), so no rail: the shared settings pane, in Work's column.
 */
import { Navigate } from "react-router-dom";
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
 * The space's settings index: the first entry the sidebar's group lists for this caller, on every
 * width (a phone's sidebar sheet lists them).
 */
export function SpaceSettingsIndexRedirect() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  const { scope: address } = useSettingsAddress();
  // Until the permissions load every entry reads as refused.
  if (!ready) return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, "workspace", address)} replace />;
}
