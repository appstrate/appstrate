// SPDX-License-Identifier: Apache-2.0

import { useReducer, useState } from "react";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import type { RunPanelView } from "../../components/run-detail/use-run-panel";
import {
  initialRunPanel,
  runPanelReducer,
  type RunPanelPage,
  type RunPanelTab,
} from "../../lib/run-panel";

interface Shown {
  /** The run opened from the thread; `null`: whichever it ends on. */
  pickedRunId: string | null;
  tab: RunPanelTab;
  /** What the Trace opens on. */
  filter?: TranscriptFilter | undefined;
}

const LAST_RUN: Shown = { pickedRunId: null, tab: "overview" };

/**
 * The side panel of a run's page (`useRunPanel`), in the chat: the address names no run there, nor a
 * tab, so what it shows is held here. Closed at first, as the assistant's.
 */
export function useAgentConversationPanel() {
  const [state, dispatch] = useReducer(runPanelReducer, null, () =>
    initialRunPanel({ entry: "", runId: "", named: false, docked: false, remembered: false }),
  );
  const [shown, setShown] = useState(LAST_RUN);
  const { pickedRunId, tab, filter } = shown;
  const view: RunPanelView = {
    state,
    dispatch,
    tab,
    selectTab: (next, on) => {
      setShown((before) => ({ ...before, tab: next, filter: on }));
      dispatch({ type: "open" });
    },
    onOpen: () => dispatch({ type: "open" }),
    onClose: () => dispatch({ type: "close" }),
    onClosed: () => setShown(LAST_RUN),
  };
  return {
    ...view,
    pickedRunId,
    filter,
    openTab: (runId: string, next: RunPanelTab) => {
      setShown({ pickedRunId: runId, tab: next });
      dispatch({ type: "open" });
    },
    openPage: (runId: string, page: RunPanelPage) => {
      // A line is read over its run's Trace.
      setShown((before) => ({
        pickedRunId: runId,
        tab: page.kind === "line" ? "trace" : before.tab,
      }));
      dispatch({ type: "show-page", runId, page, moves: false });
    },
  };
}

export type AgentConversationPanel = ReturnType<typeof useAgentConversationPanel>;
