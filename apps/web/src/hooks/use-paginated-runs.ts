// SPDX-License-Identifier: Apache-2.0

import { partialMatchKey, useInfiniteQuery } from "@tanstack/react-query";
import { canReadRuns } from "@appstrate/core/permissions";
import { client } from "../api/client";
import { scopeHeader } from "../lib/scoping-headers";
import { useListScope } from "./use-org-scope";
import { usePermissions } from "./use-permissions";
import { paginatedRunsKeys } from "../lib/query-keys";
import type { RunSpaceScope } from "../lib/space-filter";
import { keysetPaging } from "@appstrate/ui/keyset-paging";
import type { EnrichedRun, ListEnvelope } from "@appstrate/shared-types";
import { activeRunStatusValues, type RunStatus } from "@appstrate/core/run-status";
import { periodStartDate, type RunPeriod } from "../lib/run-period";

export type RunKindFilter = "all" | "package" | "inline";

interface UseRunsOptions {
  packageId?: string;
  scheduleId?: string;
  user?: "me";
  kind?: RunKindFilter;
  /** Several travel as one comma-separated value; the route refuses a value outside the enum. */
  status?: RunStatus[];
  /** Free text matched against the agent, the error and the run number. */
  search?: string;
  /** The caller's unread runs only. */
  unread?: boolean;
  /** Ignored for a schedule's list. */
  period?: RunPeriod;
  /** Every space the reader reaches (`GET /api/orgs/{orgId}/runs`); ignored for a schedule's list. */
  spanning?: boolean;
  /**
   * Narrows an org-wide list to team or personal spaces (`space_kind`) or to these spaces
   * (`spaceId`); ignored off the org-wide route.
   */
  spaces?: RunSpaceScope;
  /** Roots or sub-runs only; every run when absent. Ignored for a schedule's list, whose runs are roots. */
  level?: "root" | "sub";
  /** Only the messages of conversations, or only the other runs. */
  inConversation?: boolean;
  /**
   * One row per run, where a row stands for a conversation held with runs: for a read that counts
   * runs, or asks whether one exists, and draws no line.
   */
  everyRun?: boolean;
  enabled?: boolean;
  limit?: number;
}

const RUNS_PAGE_SIZE = 25;

/** One page of runs, newest first. */
export type RunsPage = ListEnvelope<EnrichedRun> & { total: number };

/** Keep previous rows only when every criterion except the search is unchanged. */
export function keepsRunRows(
  previousKey: readonly unknown[],
  currentKey: ReturnType<typeof paginatedRunsKeys.list>,
) {
  const [family, org, space, { search: _search, ...filters }] = currentKey;
  return partialMatchKey(previousKey, [family, org, space, filters]);
}

/** The runs list, paged with `fetchNextPage`. */
export function useRuns({
  packageId,
  scheduleId,
  user,
  kind,
  status,
  search,
  unread,
  period,
  spanning,
  spaces,
  level,
  inConversation,
  everyRun = false,
  enabled = true,
  limit = RUNS_PAGE_SIZE,
}: UseRunsOptions) {
  const { can } = usePermissions();
  const canRead = canReadRuns(can) && (!scheduleId || can("schedules:read"));
  const acrossSpaces = !scheduleId && !!spanning;
  const scope = useListScope(acrossSpaces, canRead);
  const { orgId, keySpace } = scope;
  const fold = everyRun ? undefined : "conversation";

  const statusKey = status && status.length > 0 ? status.join(",") : undefined;
  const statusQuery = status && status.length > 0 ? status : undefined;
  const spaceIdsQuery =
    spaces?.spaceIds && spaces.spaceIds.length > 0 ? spaces.spaceIds : undefined;

  // A key discriminator, never requested: it keeps one agent's or schedule's list apart from the page's.
  const endpoint = scheduleId
    ? `/schedules/${scheduleId}/runs`
    : packageId
      ? `/agents/${packageId}/runs`
      : `/runs`;

  const currentKey = paginatedRunsKeys.list(orgId, keySpace, {
    endpoint,
    user,
    kind,
    status: statusKey,
    unread,
    period,
    // The key carries these only where the request does.
    spaceKind: acrossSpaces ? spaces?.spaceKind : undefined,
    spaceIds: acrossSpaces ? spaceIdsQuery?.join(",") : undefined,
    level: scheduleId ? undefined : level,
    inConversation,
    fold,
    search,
    limit,
  });

  return useInfiniteQuery({
    queryKey: currentKey,
    queryFn: ({ pageParam, signal }) =>
      fetchRunPage(
        {
          packageId,
          scheduleId,
          user,
          kind,
          status: statusQuery,
          search,
          unread,
          period,
          acrossOrgId: scope.acrossOrgId,
          spaceId: scope.spaceId,
          spaces: { spaceKind: spaces?.spaceKind, spaceIds: spaceIdsQuery },
          level,
          inConversation,
          fold,
          limit,
          startingAfter: pageParam,
        },
        signal,
      ),
    ...keysetPaging,
    placeholderData: (prev, prevQuery) =>
      prevQuery && keepsRunRows(prevQuery.queryKey, currentKey) ? prev : undefined,
    enabled: enabled && scope.enabled,
  });
}

/** The first page only; the same cache entry as the list of the same options. */
export function useFirstRunsPage(options: UseRunsOptions) {
  const query = useRuns(options);
  return { ...query, data: query.data?.pages[0] };
}

/** An agent's latest run in every space the reader reaches. */
export function useAgentLatestRunAcross(packageId: string, { enabled }: { enabled: boolean }) {
  return useFirstRunsPage({ packageId, spanning: true, everyRun: true, limit: 1, enabled });
}

const IN_FLIGHT_PAGE = 25;
const IN_FLIGHT: RunStatus[] = [...activeRunStatusValues];

/**
 * An agent's runs in flight (`pending`, `running`) in every space the reader reaches, and their
 * `total`. `busyIn(spaceId)`: a run of that space is on the first page, or the page is loading.
 * Past the first page the delete route refuses, atomically, what this offers.
 */
export function useAgentRunsInFlightAcross(packageId: string, { enabled }: { enabled: boolean }) {
  const query = useFirstRunsPage({
    packageId,
    spanning: true,
    status: IN_FLIGHT,
    everyRun: true,
    limit: IN_FLIGHT_PAGE,
    enabled,
  });
  const page = query.data;
  return {
    ...query,
    total: page?.total,
    busyIn: (spaceId: string) => !page || page.data.some((run) => run.spaceId === spaceId),
  };
}

/** The org when it spans its spaces, else the space it is read in, named on the request. */
type RunPageRequest = Omit<UseRunsOptions, "spanning" | "everyRun" | "enabled"> & {
  fold?: "conversation";
  limit: number;
  startingAfter?: string;
  acrossOrgId: string | null;
  spaceId?: string | null;
};

/** The list schema types a row as optional-keyed (`?fields=`); this page never sends `fields`, so rows are whole. */
const wholeRows = (page: Omit<RunsPage, "data"> & { data: Partial<EnrichedRun>[] }): RunsPage => ({
  ...page,
  data: page.data as EnrichedRun[],
});

/** One page: a schedule's runs, else the current space's runs, or the org's with `acrossOrgId`. Exported for its test. */
export async function fetchRunPage(
  {
    packageId,
    scheduleId,
    user,
    kind,
    status,
    search,
    unread,
    period,
    acrossOrgId,
    spaceId,
    spaces,
    level,
    inConversation,
    fold,
    limit,
    startingAfter,
  }: RunPageRequest,
  signal?: AbortSignal,
): Promise<RunsPage> {
  const everyList = {
    limit,
    startingAfter,
    status,
    q: search || undefined,
    in_conversation: inConversation,
    fold,
  };
  if (scheduleId) {
    const { data } = await client.GET("/api/schedules/{id}/runs", {
      params: {
        path: { id: scheduleId },
        query: everyList,
        header: scopeHeader({ spaceId }),
      },
      signal,
    });
    return wholeRows(data!);
  }
  const query = {
    ...everyList,
    packageId,
    user,
    kind: kind && kind !== "all" ? kind : undefined,
    unread: unread || undefined,
    level,
    // Counted back from each page's request: a later page's bound moves by the seconds between
    // them, as « the last 7 days » does.
    start_date: period ? periodStartDate(period, Date.now()) : undefined,
  };
  if (acrossOrgId) {
    const { data } = await client.GET("/api/orgs/{orgId}/runs", {
      params: {
        path: { orgId: acrossOrgId },
        query: { ...query, space_kind: spaces?.spaceKind, spaceId: spaces?.spaceIds },
      },
      signal,
    });
    return wholeRows(data!);
  }
  const { data } = await client.GET("/api/runs", {
    params: { query, header: scopeHeader({ spaceId }) },
    signal,
  });
  return wholeRows(data!);
}
