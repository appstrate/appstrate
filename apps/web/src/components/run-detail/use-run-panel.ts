// SPDX-License-Identifier: Apache-2.0

import { useEffect, useReducer } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { createLocalStore, flagCodec, LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import { useMediaQuery } from "../../hooks/use-media-query";
import type { RunPageState } from "../../hooks/use-run-page-href";
import { addressedCall } from "../../lib/run-trace";
import {
  initialRunPanel,
  namedTab,
  runPanelReducer,
  tabAddress,
  type RunPanelState,
  type RunPanelTab,
} from "../../lib/run-panel";
import type { StoredPanelFile } from "../side-panel/file-page";
import type { PanelTab } from "../side-panel/panel-content";
import { PANEL_DOCKS } from "../side-panel/panel-width";

/** A run's three tabs, by their names: its page's, and an agent's of the chat. */
export function useRunTabs(): PanelTab<RunPanelTab>[] {
  const { t } = useTranslation("agents");
  return [
    { id: "overview", label: t("run.tabOverview") },
    { id: "results", label: t("run.tabResults") },
    { id: "trace", label: t("run.tabTrace") },
  ];
}

/** The reader's last choice on a docked panel. */
const panelOpenStore = createLocalStore(LOCAL_STORAGE_KEYS.runPanelOpen, flagCodec(true));

/** The panel on screen: the page starts from the one its route's skeleton drew while its code loaded. */
let shown: RunPanelState | null = null;

/**
 * The state of the side panel on the page of run `runId`: its tab is the address's, the rest is
 * `runPanelReducer`'s. Called above the exchange, which a sub-run's page changes.
 */
export function useRunPanel(runId: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const docked = useMediaQuery(PANEL_DOCKS);
  const { pathname, search, hash, key } = location;
  // A hash typed in the address bar changes the address alone: every such entry has the same key.
  const entry = key + search + hash;
  const tab = namedTab(location);
  const inPlace = (location.state as RunPageState | null)?.inPlace;
  const line = tab === "trace" && !inPlace ? addressedCall(search) : undefined;
  const arrival = { entry, runId, named: tab !== null, line, docked };
  const [state, dispatch] = useReducer(runPanelReducer, null, () =>
    shown?.entry === entry
      ? shown
      : initialRunPanel({ ...arrival, remembered: panelOpenStore.read() }),
  );
  if (state.entry !== entry) dispatch({ type: "arrive", ...arrival });
  useEffect(() => {
    shown = state;
    return () => {
      shown = null;
    };
  }, [state]);

  /** Opens the panel on a tab, the Trace on `filter`. */
  const selectTab = (next: RunPanelTab, filter?: TranscriptFilter) => {
    dispatch({ type: "open" });
    // A tab press activates twice before React renders again: the live address knows of the first.
    const live = window.location;
    const address = tabAddress(live, next, filter);
    if (address.search === live.search && next === (namedTab(live) ?? "overview")) return;
    void navigate({ pathname, ...address });
  };
  /** The reader's own choice, which a docked panel remembers. */
  const choose = (type: "open" | "close") => () => {
    dispatch({ type });
    if (docked) panelOpenStore.write(type === "open");
  };
  /** Its address names no tab once it has slid out: until then, the tab is drawn. */
  const onClosed = () => {
    // A link followed meanwhile, whose page is still to come.
    if (window.location.pathname !== pathname) return;
    const address = tabAddress(location, "overview");
    if (address.search === search && address.hash === hash) return;
    void navigate({ pathname, ...address }, { replace: true, state: location.state });
  };

  return {
    state,
    dispatch,
    tab: tab ?? ("overview" as const),
    selectTab,
    onOpen: choose("open"),
    onClose: choose("close"),
    onClosed,
    /** From inside the panel, over what it shows. */
    openFile: (file: StoredPanelFile) =>
      dispatch({ type: "open-page", page: { kind: "file", file } }),
  };
}

export type RunPanel = ReturnType<typeof useRunPanel>;
