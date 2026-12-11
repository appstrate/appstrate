// SPDX-License-Identifier: Apache-2.0

/**
 * The space's settings, drawn inside the Work frame's page area with a secondary rail: general,
 * members, API keys, end users (their tabs) and webhooks, each as the space and the role reach it.
 * The space is the Work frame's selector's, not the rail's.
 */
import { useTranslation } from "react-i18next";
import { SettingsSecondaryLayout } from "../pages/settings/layout";
import type { SettingsScope } from "../lib/route-access";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

export function SpaceSettingsLayout() {
  const { t } = useTranslation("common");
  return <SettingsSecondaryLayout scopes={SCOPES} listTitle={t("nav.settings")} />;
}

export { SpaceSettingsSkeleton } from "../components/loading-skeletons";
