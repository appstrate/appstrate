// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { realtimeRunsUrl } from "@appstrate/core/realtime-url";
import { parseSseJsonData } from "@appstrate/core/sse";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import {
  runMetricEventSchema,
  runUpdateEventSchema,
  TERMINAL_RUN_STATUSES,
  type EnrichedRun,
  type RunMetricEvent,
  type RunUpdateEvent,
} from "@appstrate/shared-types";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { useViewAsHeader } from "../stores/view-as-store";
import { patchRunDetail, refreshEndedRun } from "./use-global-run-sync";
import { runKeys } from "../lib/query-keys";

export type { RunMetricEvent } from "@appstrate/shared-types";

interface RunRealtimeHandlers {
  onMetric?: (metric: RunMetricEvent) => void;
}

/**
 * A run that answers a message ends on this stream alone: the organization's never carries it, so
 * what it settled is read again from here. Any other run is refreshed by the organization's.
 */
function followRunUpdate(qc: QueryClient, orgId: string, spaceId: string, evt: RunUpdateEvent) {
  if (!patchRunDetail(qc, orgId, spaceId, evt) || !TERMINAL_RUN_STATUSES.has(evt.status)) return;
  const run = qc.getQueryData<EnrichedRun>(runKeys.detail(orgId, spaceId, evt.id));
  if (run?.message_session_id) refreshEndedRun(qc, orgId, spaceId);
}

/**
 * Subscribe to live metric updates for one run over a single SSE connection. `run_update` is
 * applied here too: the route opens every connection with a status snapshot, closing the gap when
 * the global stream missed a frame.
 */
export function useRunRealtime(runId: string | null | undefined, handlers: RunRealtimeHandlers) {
  // A dependency: the stream's URL carries it, so entering/leaving a preview must reopen it.
  const viewAs = useViewAsHeader();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const qc = useQueryClient();
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (!runId || !orgId || !spaceId) return;

    const controller = new AbortController();
    // Declare only the dispatched channels, or the stream also carries `connection_update` and
    // `chat_session_update`.
    const url = realtimeRunsUrl({
      orgId,
      spaceId,
      runId,
      channels: ["run_update", "run_metric"],
      viewAs,
    });

    void followSseStream(url, controller.signal, {
      onFrame: ({ event, data }) => {
        if (event === "run_update") {
          const parsed = runUpdateEventSchema.safeParse(parseSseJsonData(data));
          if (parsed.success) followRunUpdate(qc, orgId, spaceId, parsed.data);
        } else if (event === "run_metric") {
          const parsed = runMetricEventSchema.safeParse(parseSseJsonData(data));
          if (parsed.success) handlersRef.current.onMetric?.(parsed.data);
        }
      },
    });

    return () => controller.abort();
  }, [runId, orgId, spaceId, qc, viewAs]);
}
