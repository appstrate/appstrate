// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";
import { runRest } from "../lib/addresses";
import { tabHash, type RunPanelTab } from "../lib/run-panel";
import { entryLink } from "../lib/run-trace";
import { useReachableSpaceLink } from "./use-can-reach";
import { useChatPath, useStudioPath } from "./use-scope";

type RunPageTarget = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/** The tab the side panel of a run's page shows; `null` while it is closed, and on any other page. */
export const ShownRunTabContext = createContext<RunPanelTab | null>(null);

/** What a navigation to a run's page tells it beside its address. */
export interface RunPageState {
  /** The `conversationKey` of its exchange, before the run is read. */
  exchange?: string;
  /** To a call of its Trace: its line there, not its page. */
  inPlace?: true;
}

/** From where the call is read already: what matters is what stands around it. */
export const IN_PLACE: RunPageState = { inPlace: true };

/**
 * A run's page, entering its space when it is not the working one: none when the run has no
 * agent left to live under or its page does not open for the reader. From another run's page it
 * opens on the tab shown there, unless told `tab`.
 */
export function useRunPageLink(): (run: RunPageTarget, tab?: RunPanelTab) => string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  const shown = useContext(ShownRunTabContext) ?? "overview";
  return useCallback(
    ({ id, packageId, spaceId }, tab = shown) => {
      const page = packageId && linkInSpace(studio(runRest(packageId, id)), spaceId);
      return page ? page + tabHash(tab) : undefined;
    },
    [linkInSpace, studio, shown],
  );
}

export function useRunPageHref(run: RunPageTarget): string | undefined {
  return useRunPageLink()(run);
}

/** What a link to a line of a Trace names: its entry, and the call when it is one of its calls. */
type TraceTarget = Pick<TranscriptItem, "entryId"> & Partial<Pick<ToolCallItem, "callId">>;

/** A line of a run in the run's Trace: its page, or the line with {@link IN_PLACE}. None until it is stored. */
export function useTraceLink(): (run: RunPageTarget, line: TraceTarget) => string | undefined {
  const runPage = useRunPageLink();
  return useCallback(
    (run, { entryId, callId }) => {
      const page = entryId && runPage(run, "overview");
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
