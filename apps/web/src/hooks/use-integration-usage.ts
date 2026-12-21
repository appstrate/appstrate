// SPDX-License-Identifier: Apache-2.0

/**
 * What an integration's recorded calls add up to: in a space, that space's; in « Tous les
 * espaces », every space where the reader configures integrations, from the organization's routes.
 * The caller judges the permissions those routes ask.
 */

import { hashKey, useInfiniteQuery, type QueryKey } from "@tanstack/react-query";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { $api, client, type paths } from "../api/client";
import type { CallFilters } from "../lib/usage-view";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";
import type { UsageRange } from "../lib/usage-period";
import { useListScope } from "./use-org-scope";
import { useSpansSpaces } from "./use-spans-spaces";

type Answer<Path extends "usage" | "unused-access"> =
  paths[`/api/integrations/{packageId}/${Path}`]["get"]["responses"][200]["content"]["application/json"];

export type IntegrationUsage = Answer<"usage">;
export type UnusedAccess = Answer<"unused-access">;
export type IntegrationCall =
  paths["/api/integrations/calls"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

const CALLS_PAGE_SIZE = 50;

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

/** Whether two pages of calls differ by their period or their filters alone. */
export function sameJournal(previous: QueryKey, current: QueryKey): boolean {
  const read = (key: QueryKey) => {
    const { params } = key[key.length - 1] as {
      params: { query: { integration_package_id: string } };
    };
    const { query, ...where } = params;
    return hashKey([...key.slice(0, -1), where, query.integration_package_id]);
  };
  return read(previous) === read(current);
}

const bounds = (range: UsageRange) => ({
  start_date: range.start.toISOString(),
  end_date: range.end.toISOString(),
});

export function useIntegrationUsage(packageId: string, range: UsageRange) {
  return useUsageRead(packageId, range, {}, true);
}

/** Under `filters`; with none it sends nothing and shares the period's own read, which the tab holds. */
export function useFilteredUsage(packageId: string, range: UsageRange, filters: CallFilters) {
  return useUsageRead(packageId, range, filters, Object.keys(filters).length > 0);
}

function useUsageRead(
  packageId: string,
  range: UsageRange,
  filters: CallFilters,
  enabled: boolean,
) {
  const scope = useUsageScope(packageId, enabled);
  const query = { ...bounds(range), time_zone: range.timeZone, ...filters };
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

/** The calls the usage counts, newest first, under the same period and filters. */
export function useIntegrationCalls(packageId: string, range: UsageRange, filters: CallFilters) {
  const { spanning, here, across, readsHere, readsAcross } = useUsageScope(packageId, true);
  const { header } = here;
  const { orgId } = across.path;
  const query = {
    integration_package_id: packageId,
    ...bounds(range),
    ...filters,
    limit: CALLS_PAGE_SIZE,
  };
  const queryKey: QueryKey = spanning
    ? pagedQueryKey("/api/orgs/{orgId}/integrations/calls", { params: { path: { orgId }, query } })
    : pagedQueryKey("/api/integrations/calls", { params: { header, query } });
  return useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      const page = { ...query, startingAfter: pageParam };
      const { data } = spanning
        ? await client.GET("/api/orgs/{orgId}/integrations/calls", {
            params: { path: { orgId }, query: page },
            signal,
          })
        : await client.GET("/api/integrations/calls", { params: { header, query: page }, signal });
      return data!;
    },
    ...keysetPaging,
    // Rows stay on screen (`isPlaceholderData`) while another period or filter is read.
    placeholderData: (previous, query) =>
      query && sameJournal(query.queryKey, queryKey) ? previous : undefined,
    enabled: readsHere || readsAcross,
  });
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
