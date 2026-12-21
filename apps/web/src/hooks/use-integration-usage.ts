// SPDX-License-Identifier: Apache-2.0

/**
 * What an integration's recorded calls add up to: in a space, that space's; in « Tous les
 * espaces », every space where the reader configures integrations, from the organization's routes.
 * The caller judges the permissions those routes ask.
 */

import { $api, type paths } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";
import type { UsageRange } from "../lib/usage-period";
import { useListScope } from "./use-org-scope";
import { useSpansSpaces } from "./use-spans-spaces";

type Answer<Path extends "usage" | "unused-access"> =
  paths[`/api/integrations/{packageId}/${Path}`]["get"]["responses"][200]["content"]["application/json"];

export type IntegrationUsage = Answer<"usage">;
export type UnusedAccess = Answer<"unused-access">;

function useUsageScope(packageId: string, enabled: boolean) {
  const spanning = useSpansSpaces();
  const scope = useListScope(spanning, true);
  return {
    spanning,
    here: {
      path: { packageId },
      header: scopeHeader({ orgId: scope.orgId, spaceId: scope.spaceId }),
    },
    across: { path: { orgId: scope.acrossOrgId ?? "", ...splitPackageRef(packageId) } },
    readsHere: enabled && scope.enabled && !spanning,
    readsAcross: enabled && scope.enabled && spanning,
  };
}

export function useIntegrationUsage(packageId: string, range: UsageRange) {
  const scope = useUsageScope(packageId, true);
  const query = {
    start_date: range.start.toISOString(),
    end_date: range.end.toISOString(),
    time_zone: range.timeZone,
  };
  const here = $api.useQuery(
    "get",
    "/api/integrations/{packageId}/usage",
    { params: { ...scope.here, query } },
    { enabled: scope.readsHere },
  );
  const across = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/integrations/{scope}/{name}/usage",
    { params: { ...scope.across, query } },
    { enabled: scope.readsAcross },
  );
  return scope.spanning ? across : here;
}

export function useIntegrationUnusedAccess(packageId: string, enabled: boolean) {
  const scope = useUsageScope(packageId, enabled);
  const here = $api.useQuery(
    "get",
    "/api/integrations/{packageId}/unused-access",
    { params: scope.here },
    { enabled: scope.readsHere },
  );
  const across = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access",
    { params: scope.across },
    { enabled: scope.readsAcross },
  );
  return scope.spanning ? across : here;
}
