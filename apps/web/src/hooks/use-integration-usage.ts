// SPDX-License-Identifier: Apache-2.0

/**
 * What an integration's recorded calls add up to: in a space, that space's; in « Tous les
 * espaces », every space where the reader configures integrations, from the organization's routes.
 * The caller judges the permissions those routes ask.
 */

import { useInfiniteQuery, useQuery, type QueryKey } from "@tanstack/react-query";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { $api, client, type paths } from "../api/client";
import type { CallFilters } from "../lib/usage-view";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";
import type { UsageRange } from "../lib/usage-period";
import { useListScope, useSpaceReadScope } from "./use-org-scope";
import { useSpansSpaces } from "./use-spans-spaces";

type Answer<Path extends "usage" | "unused-access"> =
  paths[`/api/integrations/{packageId}/${Path}`]["get"]["responses"][200]["content"]["application/json"];

export type IntegrationUsage = Answer<"usage">;
export type UnusedAccess = Answer<"unused-access">;
export type IntegrationCall =
  paths["/api/integrations/calls"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

const CALLS_PAGE_SIZE = 50;
/** The most a page holds: an action that made more calls shows the latest. */
const ACTION_CALLS_MAX = 200;

function useUsageScope(packageId: string, enabled = true) {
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

const bounds = ({ start, end }: UsageRange) => ({
  start_date: start.toISOString(),
  end_date: end?.toISOString(),
});

export function useIntegrationUsage(
  packageId: string,
  range: UsageRange,
  filters: CallFilters = {},
) {
  const scope = useUsageScope(packageId);
  const query = { ...bounds(range), timezone: range.timeZone, ...filters };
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
  const { spanning, here, across, readsHere, readsAcross } = useUsageScope(packageId);
  const { header } = here;
  const { orgId } = across.path;
  const journal = JSON.stringify([orgId, header, packageId]);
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
    meta: { journal },
    placeholderData: (previous, previousQuery) =>
      previousQuery?.meta?.journal === journal ? previous : undefined,
    enabled: readsHere || readsAcross,
  });
}

/**
 * One recorded call by its id, whatever the period and filters around it: `null` when the journal
 * no longer holds it. No route reads one call, but the ids are the list's cursor.
 */
export function useIntegrationCall(packageId: string, id: number | null) {
  const scope = useUsageScope(packageId, id !== null);
  const query = {
    integration_package_id: packageId,
    startingAfter: String((id ?? 0) + 1),
    limit: 1,
  };
  const select = ({ data }: { data: IntegrationCall[] }) =>
    data.find((call) => call.id === id) ?? null;
  const here = $api.useQuery(
    "get",
    "/api/integrations/calls",
    { params: { header: scope.here.header, query } },
    { enabled: scope.readsHere, select },
  );
  const across = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/integrations/calls",
    { params: { path: { orgId: scope.across.path.orgId }, query } },
    { enabled: scope.readsAcross, select },
  );
  return scope.spanning ? across : here;
}

/**
 * The calls an action of a run made, newest first, for a reader who configures integrations there;
 * `spaceId` null while it is not known, and they wait for it.
 */
export function useActionCalls(
  run: { id: string; spaceId: string | null },
  { id, callId, state }: Pick<ToolCallItem, "id" | "callId" | "state">,
) {
  const { header, enabled } = useSpaceReadScope("integrations:configure", run.spaceId ?? undefined);
  const params = {
    header,
    query: { runId: run.id, tool_call_id: callId, limit: ACTION_CALLS_MAX },
  };
  return useQuery({
    // By action: what was read for an earlier one of its id lacks its own calls.
    queryKey: ["get", "/api/integrations/calls", { params }, id],
    queryFn: async ({ signal }) =>
      (await client.GET("/api/integrations/calls", { params, signal })).data!,
    // Its calls are recorded one by one as it runs: they are read once it has ended.
    enabled: enabled && run.spaceId !== null && state !== "running",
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
