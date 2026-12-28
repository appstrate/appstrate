// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useReducer, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { createLocalStore, flagCodec, LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import { LG_AND_UP, useMediaQuery } from "../../hooks/use-media-query";
import {
  initialRunPanel,
  namedTab,
  runPanelReducer,
  tabAddress,
  type RunPanelState,
  type RunPanelTab,
} from "../../lib/run-panel";

/** The reader's last choice on a docked panel. */
const panelOpenStore = createLocalStore(LOCAL_STORAGE_KEYS.runPanelOpen, flagCodec(true));

/** The panel of the skeleton on screen while the page's code loads: the page starts from it. */
let loading: RunPanelState | null = null;

/**
 * The state of the side panel on the page of run `runId`: its tab is the address's, the rest is
 * `runPanelReducer`'s. Called above the exchange, which a sub-run's page changes.
 */
export function useRunPanel(runId: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const docked = useMediaQuery(LG_AND_UP);
  const { pathname, search, hash, key } = location;
  // A hash typed in the address bar changes the address alone: every such entry has the same key.
  const entry = key + search + hash;
  const tab = namedTab(location);
  const arrival = { entry, runId, named: tab !== null, docked };
  const [state, dispatch] = useReducer(runPanelReducer, null, () =>
    loading?.entry === entry
      ? loading
      : initialRunPanel({ ...arrival, remembered: panelOpenStore.read() }),
  );
  if (state.entry !== entry) dispatch({ type: "arrive", ...arrival });

  // A tab press activates twice before the address follows: a second push would leave Back on the same tab.
  const asked = useRef<{ entry: string; tab: RunPanelTab } | null>(null);
  /** Opens the panel on a tab, the Trace on `filter`. */
  const selectTab = (next: RunPanelTab, filter?: TranscriptFilter) => {
    dispatch({ type: "open" });
    if (asked.current?.entry === entry && asked.current.tab === next) return;
    asked.current = { entry, tab: next };
    const address = tabAddress({ search, hash }, next, filter);
    if (address.search === search && address.hash === hash) return;
    void navigate({ pathname, ...address });
  };

  const historyState: unknown = location.state;
  const setOpen = useCallback(
    (open: boolean) => {
      dispatch({ type: open ? "open" : "close" });
      if (docked) panelOpenStore.write(open);
      if (open) return;
      const closed = tabAddress({ search, hash }, "overview");
      if (closed.search === search && closed.hash === hash) return;
      void navigate({ pathname, ...closed }, { replace: true, state: historyState });
    },
    [docked, pathname, search, hash, historyState, navigate],
  );
  const setEnlarged = useCallback(
    (enlarged: boolean) => dispatch({ type: "enlarge", enlarged }),
    [],
  );

  return { state, dispatch, tab: tab ?? ("overview" as const), selectTab, setOpen, setEnlarged };
}

export type RunPanel = ReturnType<typeof useRunPanel>;

/** {@link useRunPanel} for the skeleton of a page whose code loads: what is done to it is kept. */
export function useLoadingRunPanel(runId: string): RunPanel {
  const panel = useRunPanel(runId);
  const { state } = panel;
  useEffect(() => {
    loading = state;
    return () => {
      loading = null;
    };
  }, [state]);
  return panel;
}
