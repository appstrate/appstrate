// SPDX-License-Identifier: Apache-2.0

import { hashKey, useInfiniteQuery } from "@tanstack/react-query";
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

interface UseRunsOptions<Field extends keyof EnrichedRun = keyof EnrichedRun> {
  packageId?: string;
  scheduleId?: string;
  user?: "me";
  kind?: RunKindFilter;
  /** Several travel as one comma-separated value; the route refuses a value outside the enum. */
  status?: RunStatus[];
  /** Also the messages of the reader's own conversations. Ignored for a schedule's list. */
  messages?: boolean;
  /** Free text matched against the agent, the error and the run number. */
  search?: string;
  /** The caller's unread runs only. */
  unread?: boolean;
  /** Only the runs that wait for the caller's answer. */
  awaitingAnswer?: boolean;
  /** Ignored for a schedule's list. */
  period?: RunPeriod;
  /** Every space the reader reaches (`GET /api/orgs/{orgId}/runs`); ignored for a schedule's list. */
  spanning?: boolean;
  /**
   * Narrows an org-wide list to the team spaces (`space_kind`) or to these spaces (`spaceId`);
   * ignored off the org-wide route.
   */
  spaces?: RunSpaceScope;
  /** Roots or sub-runs only; every run when absent. Ignored for a schedule's list, whose runs are roots. */
  level?: "root" | "sub";
  /** Only the messages of conversations, or only the other runs. */
  inConversation?: boolean;
  /** One row per run, never per conversation: for a read that counts or looks up runs. */
  everyRun?: boolean;
  /** What each row carries beside its id; the whole row when absent. */
  fields?: readonly Field[];
  enabled?: boolean;
  limit?: number;
}

const RUNS_PAGE_SIZE = 25;

/** One page of runs, newest first. */
export type RunsPage<Row = EnrichedRun> = ListEnvelope<Row> & { total: number };

type RunListKey = ReturnType<typeof paginatedRunsKeys.list>;

/** Keep previous rows only when every criterion except the search is unchanged. */
export function keepsRunRows(previous: RunListKey, current: RunListKey) {
  const [asked, held] = [current, previous].map(([family, org, space, filters]) =>
    hashKey([family, org, space, { ...filters, search: undefined }]),
  );
  return asked === held;
}

/** The runs list, paged with `fetchNextPage`. */
export function useRuns<Field extends keyof EnrichedRun = keyof EnrichedRun>({
  packageId,
  scheduleId,
  user,
  kind,
  status,
  search,
  unread,
  awaitingAnswer,
  messages,
  period,
  spanning,
  spaces,
  level,
  inConversation,
  everyRun = false,
  fields,
  enabled = true,
  limit = RUNS_PAGE_SIZE,
}: UseRunsOptions<Field>) {
  const { can } = usePermissions();
  const canRead = canReadRuns(can) && (!scheduleId || can("schedules:read"));
  const acrossSpaces = !scheduleId && !!spanning;
  const scope = useListScope(acrossSpaces, canRead);
  const { orgId, keySpace } = scope;
  const fold = everyRun ? undefined : "conversation";
  const fieldsQuery = fields?.join(",");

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
    awaitingAnswer,
    messages,
    period,
    // The key carries these only where the request does.
    spaceKind: acrossSpaces ? spaces?.spaceKind : undefined,
    spaceIds: acrossSpaces ? spaceIdsQuery?.join(",") : undefined,
    level: scheduleId ? undefined : level,
    inConversation,
    fold,
    fields: fieldsQuery,
    search,
    limit,
  });

  return useInfiniteQuery({
    queryKey: currentKey,
    queryFn: ({ pageParam, signal }) =>
      fetchRunPage<Pick<EnrichedRun, Field | "id">>(
        {
          packageId,
          scheduleId,
          user,
          kind,
          status: statusQuery,
          search,
          unread,
          awaitingAnswer,
          messages,
          period,
          acrossOrgId: scope.acrossOrgId,
          spaceId: scope.spaceId,
          spaces: { spaceKind: spaces?.spaceKind, spaceIds: spaceIdsQuery },
          level,
          inConversation,
          fold,
          fields: fieldsQuery,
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
export function useFirstRunsPage<Field extends keyof EnrichedRun = keyof EnrichedRun>(
  options: UseRunsOptions<Field>,
) {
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
type RunPageRequest = Omit<UseRunsOptions, "spanning" | "everyRun" | "fields" | "enabled"> & {
  fold?: "conversation";
  fields?: string;
  limit: number;
  startingAfter?: string;
  acrossOrgId: string | null;
  spaceId?: string | null;
};

/** The list schema types a row as optional-keyed (`?fields=`); every field `Row` holds is asked for. */
const askedRows = <Row extends Partial<EnrichedRun>>(
  page: RunsPage<Partial<EnrichedRun>>,
): RunsPage<Row> => ({ ...page, data: page.data as Row[] });

/** One page: a schedule's runs, else the current space's runs, or the org's with `acrossOrgId`. Exported for its test. */
export async function fetchRunPage<Row extends Partial<EnrichedRun> = EnrichedRun>(
  {
    packageId,
    scheduleId,
    user,
    kind,
    status,
    search,
    unread,
    awaitingAnswer,
    messages,
    period,
    acrossOrgId,
    spaceId,
    spaces,
    level,
    inConversation,
    fold,
    fields,
    limit,
    startingAfter,
  }: RunPageRequest,
  signal?: AbortSignal,
): Promise<RunsPage<Row>> {
  const everyList = {
    limit,
    startingAfter,
    status,
    q: search || undefined,
    in_conversation: inConversation,
    fold,
    fields,
    awaiting_answer: awaitingAnswer ? ("me" as const) : undefined,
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
    return askedRows(data!);
  }
  const query = {
    ...everyList,
    packageId,
    user,
    kind: kind && kind !== "all" ? kind : undefined,
    unread: unread || undefined,
    include_messages: messages || undefined,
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
    return askedRows(data!);
  }
  const { data } = await client.GET("/api/runs", {
    params: { query, header: scopeHeader({ spaceId }) },
    signal,
  });
  return askedRows(data!);
}
