// SPDX-License-Identifier: Apache-2.0

/** The side panel of a run's page: what an address, a press and another run do to it. Pure. */

import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import type { StoredPanelFile } from "../components/side-panel/file-page";
import { shownPage, turnedTo, type StackedPage } from "../components/side-panel/stacked-page";
import { ENTRY_PARAM, TRACE_FILTER_PARAM } from "./run-trace";
import { searchOf } from "./url-search";

const RUN_PANEL_TABS = ["overview", "results", "trace"] as const;
export type RunPanelTab = (typeof RUN_PANEL_TABS)[number];

/** The search parameter of the turns' detail, which the Overview opens. */
export const TURNS_PARAM = "turns";

interface PanelAddress {
  search: string;
  hash: string;
}

const isTab = (name: string): name is RunPanelTab =>
  (RUN_PANEL_TABS as readonly string[]).includes(name);

/** The tab an address names, by its hash or by what a tab alone shows; `null` when it names none. */
export function namedTab({ search, hash }: PanelAddress): RunPanelTab | null {
  const name = hash.slice(1);
  if (isTab(name)) return name;
  const params = new URLSearchParams(search);
  if (params.has(ENTRY_PARAM)) return "trace";
  return params.has(TURNS_PARAM) ? "overview" : null;
}

/** What names `tab` in an address: nothing for the Overview, the panel's first tab. */
export const tabHash = (tab: RunPanelTab): string => (tab === "overview" ? "" : `#${tab}`);

/** Names the Overview all the same: an address that names a tab opens a closed panel. */
export const OVERVIEW_HASH = "#overview";

/** The same page on `tab`: the Trace on `filter`, on no line, and the rest of the query kept. */
export function tabAddress(
  { search }: PanelAddress,
  tab: RunPanelTab,
  filter?: TranscriptFilter,
): PanelAddress {
  const params = new URLSearchParams(search);
  for (const param of [TRACE_FILTER_PARAM, ENTRY_PARAM]) params.delete(param);
  if (filter) params.set(TRACE_FILTER_PARAM, filter);
  return { search: searchOf(params), hash: tabHash(tab) };
}

/** A page over a tab, by the id of its line in the run's transcript, over the Trace, or by its file. */
export type RunPanelPage =
  /** It leads to the others, or to those of `among` alone. */
  | { kind: "line"; id: string; among?: readonly string[] | undefined }
  | { kind: "file"; file: StoredPanelFile };

type Pages = readonly StackedPage<RunPanelPage>[];

export const NO_PAGES: Pages = [];

const pageOfLine = (id: string | undefined): Pages =>
  id === undefined ? NO_PAGES : [{ page: { kind: "line", id } }];

export interface RunPanelState {
  open: boolean;
  /** Over the whole page; the desktop's alone. */
  enlarged: boolean;
  /** The entry of the history it last followed, and the run that entry is of. */
  entry: string;
  runId: string;
  /** The pages open over the tab, the shown one last, and the run they are of. */
  pages: Pages;
  pagesOf: string;
  /** The page of that run the reader is back from, until another opens. */
  leftPage: RunPanelPage | null;
  /** The address that goes with them is on its way. */
  awaited: boolean;
}

interface Arrival {
  /** What tells this entry of the history from the others. */
  entry: string;
  runId: string;
  /** Its address names a tab ({@link namedTab}). */
  named: boolean;
  /** The line of the Trace whose page it names. */
  line?: string | undefined;
  /** The panel is docked beside the page, not a sheet over it. */
  docked: boolean;
}

export type RunPanelAction =
  /** On the tab the address says. */
  | { type: "open" }
  | { type: "close" }
  | { type: "enlarge"; enlarged: boolean }
  /** From the Journal: `page`, of run `runId`. It `moves` to the address of that run, of that tab. */
  | { type: "show-page"; runId: string; page: RunPanelPage; moves: boolean }
  /** From inside the panel: over what it shows, a line in the place of another. */
  | { type: "open-page"; page: RunPanelPage }
  /** To the first `left` pages. */
  | { type: "back"; left: number }
  | ({ type: "arrive" } & Arrival);

/** As the page opens. `remembered`: the reader's last choice, which a sheet does not follow. */
export function initialRunPanel({
  entry,
  runId,
  named,
  line,
  docked,
  remembered,
}: Arrival & { remembered: boolean }): RunPanelState {
  return {
    open: named || (docked && remembered),
    enlarged: false,
    entry,
    runId,
    pages: pageOfLine(line),
    pagesOf: runId,
    leftPage: null,
    awaited: false,
  };
}

const lineOf = (page: RunPanelPage | null) => (page?.kind === "line" ? page.id : null);

/** The page shown is a line of the Trace of run `runId`: its id, else null. */
export const lineShown = ({ pages, pagesOf }: RunPanelState, runId: string): string | null =>
  pagesOf === runId ? lineOf(shownPage(pages)) : null;

/**
 * The line the Trace of run `runId` marks: the one shown, else the one the reader is back from. The
 * Trace cannot remember it by itself: React may not draw what is hidden before the way back is pressed.
 */
export const lineRead = (state: RunPanelState, runId: string): string | null =>
  lineShown(state, runId) ?? (state.pagesOf === runId ? lineOf(state.leftPage) : null);

/** Closing keeps the pages, drawn while the panel slides out: the next opening drops them. */
export function runPanelReducer(state: RunPanelState, action: RunPanelAction): RunPanelState {
  switch (action.type) {
    case "open":
      return { ...state, open: true, pages: NO_PAGES, leftPage: null };
    case "close":
      return { ...state, open: false, enlarged: false };
    case "enlarge":
      return { ...state, enlarged: action.enlarged };
    case "show-page":
      return {
        ...state,
        open: true,
        pages: [{ page: action.page }],
        pagesOf: action.runId,
        leftPage: null,
        awaited: action.moves,
      };
    case "open-page": {
      const { page } = action;
      const turns = page.kind === "line" && shownPage(state.pages)?.kind === "line";
      const pages = turns ? turnedTo(state.pages, page) : [...state.pages, { page }];
      return { ...state, pages, leftPage: null };
    }
    case "back":
      return {
        ...state,
        pages: state.pages.slice(0, action.left),
        leftPage: shownPage(state.pages),
      };
    case "arrive": {
      const { entry, runId, named, line, docked } = action;
      const another = runId !== state.runId;
      // Pressed in the Journal, the page it leads to.
      const awaited = state.awaited && state.open && state.pagesOf === runId;
      const open = named || awaited || (state.open && (docked || !another));
      return {
        open,
        enlarged: open && state.enlarged,
        entry,
        runId,
        pages: awaited || !open ? state.pages : pageOfLine(line),
        pagesOf: awaited || !open ? state.pagesOf : runId,
        leftPage: awaited || !open ? state.leftPage : null,
        awaited: false,
      };
    }
  }
}
