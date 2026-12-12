// SPDX-License-Identifier: Apache-2.0

/**
 * The space's settings, pages of the Work shell: general, members, API keys, end users (their
 * tabs) and webhooks, each as the space and the role reach it. The entries are the Studio
 * sidebar's « Espace de travail » group (`NavOrg`), so these pages draw no rail: the same settings
 * pane as the Organization and Account shells' (heading, pills and actions in the header, the
 * entry's tabs under them), in Work's column.
 */
import { Navigate } from "react-router-dom";
import { SettingsSkeleton } from "../../components/loading-skeletons";
import { usePermissions } from "../../hooks/use-permissions";
import { useOrgSlug, useStudioSpace } from "../../hooks/use-scope";
import type { SettingsScope } from "../../lib/route-access";
import { firstSettingsPath } from "./navigation";
import { SettingsPane } from "./layout";
import { useSettingsSections } from "./use-settings-sections";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

export function SpaceSettingsLayout() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  return <SettingsPane scopes={SCOPES} sections={sections} ready={ready} />;
}

/**
 * The space's settings index (`/o/<org>/s/<space>/settings`): the first entry the sidebar's group
 * lists for this caller, on every width (a phone's sidebar sheet lists them), else the first page,
 * whose gate says why it is refused.
 */
export function SpaceSettingsIndexRedirect() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  const org = useOrgSlug() ?? undefined;
  const space = useStudioSpace() ?? undefined;
  // Until the permissions load every entry reads as refused.
  if (!ready) return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, "workspace", { org, space })} replace />;
}
