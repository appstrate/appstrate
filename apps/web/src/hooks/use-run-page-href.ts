// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { runRest } from "../lib/addresses";
import { entryLink } from "../lib/run-trace";
import { useReachableSpaceLink } from "./use-can-reach";
import { useChatPath, useStudioPath } from "./use-scope";

type RunPageTarget = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/** What a navigation to a run's page tells it of the run before it is read. */
export interface RunPageState {
  /** The `conversationKey` of its exchange. */
  exchange: string;
}

/**
 * A run's page, entering its space when it is not the working one: none when the run has no
 * agent left to live under or its page does not open for the reader.
 */
export function useRunPageLink(): (run: RunPageTarget) => string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  return useCallback(
    ({ id, packageId, spaceId }) =>
      (packageId && linkInSpace(studio(runRest(packageId, id)), spaceId)) || undefined,
    [linkInSpace, studio],
  );
}

export function useRunPageHref(run: RunPageTarget): string | undefined {
  return useRunPageLink()(run);
}

/** An action of a run, on its line of the run's Trace: none until it is stored. */
export function useTraceLink(): (
  run: RunPageTarget,
  action: Pick<ToolCallItem, "entryId" | "callId">,
) => string | undefined {
  const runPage = useRunPageLink();
  return useCallback(
    (run, { entryId, callId }) => {
      const page = entryId && runPage(run);
      return page ? entryLink(page, entryId, callId) : undefined;
    },
    [runPage],
  );
}

/** Where the line of a listed run leads: the chat for a chat message, else its page. */
export function useRunLineLink(): (
  run: RunPageTarget & Pick<EnrichedRun, "message_session_id">,
) => string | undefined {
  const runPage = useRunPageLink();
  const chat = useChatPath();
  return useCallback(
    (run) => (run.message_session_id ? chat(run.message_session_id, "all") : runPage(run)),
    [runPage, chat],
  );
}
