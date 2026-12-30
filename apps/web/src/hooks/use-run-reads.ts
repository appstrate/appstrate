// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { EnrichedRun } from "@appstrate/shared-types";
import { $api, client } from "../api/client";
import { markAllReadIn } from "../lib/mark-all-read";
import { scopeHeader } from "../lib/scoping-headers";
import type { RunSpaceScope } from "../lib/space-filter";
import { useFirstRunsPage } from "./use-paginated-runs";
import {
  agentsKeys,
  paginatedRunsKeys,
  runConversationKeys,
  runKeys,
  scheduleKeys,
} from "../lib/query-keys";

/**
 * Run read state, per recipient: `unread` on a run, `unread_count` on an agent
 * and on a schedule, and the caller's total below. The run SSE stream keeps
 * them fresh (a finished run refreshes those caches); a write here refreshes
 * them at once. Reading a run also reads its notification, when the bell held
 * one: the change feed announces that write and re-reads the feed.
 */

/**
 * The caller's unread runs in the space, on every level: the Runs badge, and what « Non lus » lists on
 * « Tous ». `enabled: false` where it is not shown.
 * `spanning`: in every space the reader reaches instead, narrowed to `spaces` when given (the
 * runs page; the sidebar badge passes none and counts every space).
 */
export function useUnreadRunCount({
  enabled = true,
  spanning = false,
  spaces,
}: {
  enabled?: boolean;
  spanning?: boolean;
  spaces?: RunSpaceScope;
} = {}): number {
  const { data } = useFirstRunsPage({
    unread: true,
    limit: 1,
    enabled,
    spanning,
    spaces,
  });
  return data?.total ?? 0;
}

function invalidateRunReadState(qc: QueryClient) {
  for (const queryKey of [
    runKeys.all,
    paginatedRunsKeys.all,
    runConversationKeys.all,
    agentsKeys.all,
    scheduleKeys.listAll,
    scheduleKeys.detailAll,
    // The chat context sidebar reads this typed collection.
    ["get", "/api/runs"],
  ]) {
    void qc.invalidateQueries({ queryKey });
  }
}

/** Mark one run read. Exported for its test. */
export function useMarkRunRead() {
  const qc = useQueryClient();
  return $api.useMutation("put", "/api/runs/{id}/read", {
    // Background write: nothing for the user to act on.
    meta: { errorHandledByCaller: true },
    onSuccess: () => invalidateRunReadState(qc),
  });
}

/**
 * Showing a run that is over reads it and those above it (`unreadAbove`: one of them is unread), once
 * it ends when it is shown going. This write alone reads a failure's notice, which a later message
 * leaves and the run does not tell of: a failed run is written each time it is shown.
 */
export function useReadShownRun(run: EnrichedRun | undefined, unreadAbove: boolean) {
  const markRead = useMarkRunRead();
  const readOwed =
    isTerminalRunStatus(run?.status) &&
    (run?.unread || unreadAbove || isFailedRunStatus(run?.status));
  useEffect(() => {
    if (run && readOwed) {
      markRead.mutate({
        params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
      });
    }
  }, [run?.id, readOwed]); // oxlint-disable-line react/exhaustive-deps
}

/**
 * « Tout marquer comme lu »: the working space's runs (`null`), or every listed space's
 * (`markAllReadIn`). The read state is refreshed even when one space refused.
 */
export function useMarkAllRunsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (spaceIds: readonly string[] | null) =>
      markAllReadIn(spaceIds, (init) => client.PUT("/api/runs/read-all", init)),
    onSettled: () => invalidateRunReadState(qc),
  });
}
