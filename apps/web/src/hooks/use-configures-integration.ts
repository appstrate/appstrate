// SPDX-License-Identifier: Apache-2.0

import { useOverviewMode } from "./use-overview-mode";
import { usePermissions } from "./use-permissions";
import { useSpacesFor } from "./use-space-action";

/**
 * Whether the reader opens an integration's Configuration group (and the overview's way into it):
 * some space the integration is active in (`spaceIds`) grants `integrations:configure` (the
 * working one, with a space selected); in « Tous les espaces », where it is the organization's
 * level, `org-integrations:configure` too.
 */
export function useConfiguresIntegration(spaceIds: readonly string[]): boolean {
  const { can } = usePermissions();
  const { on: overview } = useOverviewMode();
  const configures = useSpacesFor({ permission: "integrations:configure" }, spaceIds).offered;
  return configures || (overview && can("org-integrations:configure"));
}
