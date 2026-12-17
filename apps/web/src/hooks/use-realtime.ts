// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { realtimeRunsUrl } from "@appstrate/core/realtime-url";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import {
  runMetricEventSchema,
  runUpdateEventSchema,
  type RunMetricEvent,
} from "@appstrate/shared-types";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { useViewAsHeader } from "../stores/view-as-store";
import { patchRunDetail } from "./use-global-run-sync";

export type { RunMetricEvent } from "@appstrate/shared-types";

interface RunRealtimeHandlers {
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
          const parsed = runUpdateEventSchema.safeParse(safeJsonParse(data));
          if (parsed.success) patchRunDetail(qc, orgId, spaceId, parsed.data);
        } else if (event === "run_metric") {
          const parsed = runMetricEventSchema.safeParse(safeJsonParse(data));
          if (parsed.success) handlersRef.current.onMetric?.(parsed.data);
        }
      },
    });

    return () => controller.abort();
  }, [runId, orgId, spaceId, qc, viewAs]);
}
