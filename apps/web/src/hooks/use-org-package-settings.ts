// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { $api, type paths } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { invalidatePaths, packageKeys } from "../lib/query-keys";
import { invalidateIntegrationQueries } from "./use-integrations";
import type { SettingLevel } from "../lib/setting-level";
import { useOrgOnlyScope } from "./use-org-scope";
import { useOverviewMode } from "./use-overview-mode";
import { usePermissions } from "./use-permissions";

const SETTINGS = "/api/org-packages/{scope}/{name}/settings";

/**
 * The level a package's settings sections edit: the organization's in « Tous les espaces », where
 * `orgPermission` writes them (read-only without it), else the working space's, whose sections
 * open only to whoever configures them there.
 */
export function useSettingLevel(orgPermission: string): {
  level: SettingLevel;
  canWrite: boolean;
} {
  const { on } = useOverviewMode();
  const { can } = usePermissions();
  return on
    ? { level: "organization", canWrite: can(orgPermission) }
    : { level: "space", canWrite: true };
}

/** A merge into them: an absent field is unchanged, null clears it. */
type OrgPackageSettingsPatch =
  paths[typeof SETTINGS]["patch"]["requestBody"]["content"]["application/json"];

/** The organization's settings of `packageId`; `enabled` false reads nothing. */
export function useOrgPackageSettings(packageId: string | undefined, enabled = true) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    SETTINGS,
    { params: { path: splitPackageRef(packageId ?? ""), header: scope.header } },
    { enabled: enabled && scope.enabled && !!packageId },
  );
}

/**
 * Merges into the organization's settings of `packageId`, an agent or an integration (absent
 * unchanged, null clears). Every space read of that type carrying the organization's value
 * (`organization`) is refreshed with it.
 */
export function useUpdateOrgPackageSettings(packageId: string, type: "agent" | "integration") {
  const qc = useQueryClient();
  const mutation = $api.useMutation("patch", SETTINGS, {
    onSuccess: () => {
      void invalidatePaths(qc, [SETTINGS]);
      if (type === "integration") {
        void invalidateIntegrationQueries(qc);
        return;
      }
      void invalidatePaths(qc, [
        "/api/agents/{scope}/{name}/model",
        "/api/agents/{scope}/{name}/proxy",
        "/api/agents/{scope}/{name}/run-size",
      ]);
      void qc.invalidateQueries({ queryKey: packageKeys.family("agents") });
    },
  });
  const path = splitPackageRef(packageId);
  return {
    ...mutation,
    set: (body: OrgPackageSettingsPatch) => mutation.mutate({ params: { path }, body }),
    save: (body: OrgPackageSettingsPatch) => mutation.mutateAsync({ params: { path }, body }),
  };
}
