// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { realtimeRunsUrl } from "@appstrate/core/realtime-url";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import {
  runLogEventSchema,
  runMetricEventSchema,
  runUpdateEventSchema,
  type RunLogEvent,
  type RunMetricEvent,
} from "@appstrate/shared-types";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { useViewAsHeader } from "../stores/view-as-store";
import { patchRunDetail } from "./use-global-run-sync";
import { runKeys } from "../lib/query-keys";

export type { RunLogEvent, RunMetricEvent } from "@appstrate/shared-types";

interface RunRealtimeHandlers {
  onNewLog?: (log: RunLogEvent) => void;
  onMetric?: (metric: RunMetricEvent) => void;
}

/** Parse JSON, returning `undefined` on malformed input (then safeParse rejects). */
function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Subscribe to log inserts and/or live metric updates for one run over a single SSE connection.
 * `run_update` is applied here too: the route opens every connection with a status snapshot,
 * closing the gap when the global stream missed a frame. A reconnection re-reads the run's logs,
 * which the frames missed in between would have appended.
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
    // `chat_session_update`. `verbose` keeps `run_log.data` in the payload.
    const url = realtimeRunsUrl({
      orgId,
      spaceId,
      runId,
      verbose: true,
      channels: ["run_update", "run_log", "run_metric"],
      viewAs,
    });

    void followSseStream(url, controller.signal, {
      onOpen: (reconnected) => {
        if (reconnected)
          void qc.invalidateQueries({ queryKey: runKeys.logs(orgId, spaceId, runId) });
      },
      onFrame: ({ event, data }) => {
        if (event === "run_update") {
          const parsed = runUpdateEventSchema.safeParse(safeJsonParse(data));
          if (parsed.success) patchRunDetail(qc, orgId, spaceId, parsed.data);
        } else if (event === "run_log") {
          const parsed = runLogEventSchema.safeParse(safeJsonParse(data));
          if (parsed.success) handlersRef.current.onNewLog?.(parsed.data);
        } else if (event === "run_metric") {
          const parsed = runMetricEventSchema.safeParse(safeJsonParse(data));
          if (parsed.success) handlersRef.current.onMetric?.(parsed.data);
        }
      },
    });

    return () => controller.abort();
  }, [runId, orgId, spaceId, qc, viewAs]);
}
