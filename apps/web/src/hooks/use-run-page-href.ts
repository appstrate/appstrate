// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { RUN_THREAD_HASH, runRest } from "../lib/addresses";
import { isTalkedTo } from "../lib/exchange-message";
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

/** {@link useRunPageLink}, on its Journal: the thread of its exchange. */
export function useRunThreadLink(): (run: RunPageTarget) => string | undefined {
  const runPage = useRunPageLink();
  return useCallback(
    (run) => {
      const page = runPage(run);
      return page && page + RUN_THREAD_HASH;
    },
    [runPage],
  );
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

/**
 * Where the line of a listed run leads: the chat for a chat message, else its page, on its Journal
 * when that is what there is to read, an agent made to be talked to, or to do, a question to answer.
 */
export function useRunLineLink(): (
  run: RunPageTarget &
    Pick<EnrichedRun, "message_session_id" | "status" | "answered"> &
    Parameters<typeof isTalkedTo>[0],
) => string | undefined {
  const runPage = useRunPageLink();
  const thread = useRunThreadLink();
  const chat = useChatPath();
  return useCallback(
    (run) => {
      if (run.message_session_id) return chat(run.message_session_id, "all");
      const waits = run.status === "input_required" && !run.answered;
      return (waits || isTalkedTo(run) ? thread : runPage)(run);
    },
    [runPage, thread, chat],
  );
}
