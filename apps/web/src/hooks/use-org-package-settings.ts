// SPDX-License-Identifier: Apache-2.0

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { $api, type paths } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { invalidateOrgPackageSettings, invalidatePaths, packageKeys } from "../lib/query-keys";
import { invalidateIntegrationQueries } from "./use-integrations";
import { resetBody, type ResetTarget, type SettingLevel } from "../lib/setting-level";
import { useOrgOnlyScope } from "./use-org-scope";
import { useOverviewMode } from "./use-overview-mode";
import { usePermissions } from "./use-permissions";
import { useSpacesFor } from "./use-space-action";

const SETTINGS = "/api/org-packages/{scope}/{name}/settings";
const RESET = "/api/org-packages/{scope}/{name}/settings/reset";

export type PackageKind = "agent" | "integration";

/**
 * Per package type: what configures it in a space and at the organization's level, why a space
 * reads « Lecture seule » in the overrides popover, and the space reads carrying the
 * organization's settings, refreshed after a write at its level.
 */
export const PACKAGE_LEVELS = {
  agent: {
    spacePermission: "agents:configure",
    orgPermission: "org-agents:configure",
    readOnlyReason: "levelOverrides.readOnlyReason.agent",
    invalidate: (qc: QueryClient) => {
      void invalidatePaths(qc, [
        "/api/agents/{scope}/{name}/model",
        "/api/agents/{scope}/{name}/proxy",
        "/api/agents/{scope}/{name}/run-size",
        // The models' pinned counts.
        "/api/model-configs",
      ]);
      void qc.invalidateQueries({ queryKey: packageKeys.family("agents") });
    },
  },
  integration: {
    spacePermission: "integrations:configure",
    orgPermission: "org-integrations:configure",
    readOnlyReason: "levelOverrides.readOnlyReason.integration",
    invalidate: (qc: QueryClient) => void invalidateIntegrationQueries(qc),
  },
} as const;

/** The level settings sections edit: the organization's in « Tous les espaces », else the space's. */
export function useSettingLevel(type: PackageKind): { level: SettingLevel; canWrite: boolean } {
  const { on } = useOverviewMode();
  const { can } = usePermissions();
  return on
    ? { level: "organization", canWrite: can(PACKAGE_LEVELS[type].orgPermission) }
    : { level: "space", canWrite: true };
}

/**
 * Whether the reader configures the package somewhere: a space of `spaceIds` grants it (the
 * working one, with a space selected), or, in « Tous les espaces », the organization's level.
 */
export function useConfiguresPackage(type: PackageKind, spaceIds: readonly string[]): boolean {
  const { can } = usePermissions();
  const { on: overview } = useOverviewMode();
  const { spacePermission, orgPermission } = PACKAGE_LEVELS[type];
  const configures = useSpacesFor({ permission: spacePermission }, spaceIds).offered;
  return configures || (overview && can(orgPermission));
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
 * Merges into the organization's settings of `packageId`, refreshing every space read carrying
 * them.
 */
export function useUpdateOrgPackageSettings(packageId: string, type: PackageKind) {
  const qc = useQueryClient();
  const mutation = $api.useMutation("patch", SETTINGS, {
    onSuccess: () => {
      void invalidateOrgPackageSettings(qc);
      PACKAGE_LEVELS[type].invalidate(qc);
    },
  });
  const path = splitPackageRef(packageId);
  return {
    ...mutation,
    set: (body: OrgPackageSettingsPatch) => mutation.mutate({ params: { path }, body }),
    save: (body: OrgPackageSettingsPatch) => mutation.mutateAsync({ params: { path }, body }),
  };
}

/**
 * Returns spaces to the organization's value of one setting of `packageId`. The answer is the
 * organization's settings, written into their cache; the space reads it changed are refreshed.
 */
export function useResetOrgPackageSettings(packageId: string, type: PackageKind) {
  const qc = useQueryClient();
  const scope = useOrgOnlyScope();
  const path = splitPackageRef(packageId);
  const mutation = $api.useMutation("post", RESET, {
    onSuccess: (settings) => {
      qc.setQueryData(
        $api.queryOptions("get", SETTINGS, { params: { path, header: scope.header } }).queryKey,
        settings,
      );
      PACKAGE_LEVELS[type].invalidate(qc);
    },
  });
  return {
    ...mutation,
    /** The spaces of the write in flight, none while idle. */
    pendingIds: mutation.isPending ? (mutation.variables?.body.space_ids ?? []) : null,
    reset: (target: ResetTarget, spaceIds: readonly string[], onSuccess?: () => void) =>
      mutation.mutate({ params: { path }, body: resetBody(target, spaceIds) }, { onSuccess }),
  };
}
