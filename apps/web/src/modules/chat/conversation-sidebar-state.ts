// SPDX-License-Identifier: Apache-2.0

import type { ThreadItem } from "@appstrate/module-chat/ui";
import type { PanelFile } from "../../components/side-panel/file-page";
import { shownPage, turnedTo, type StackedPage } from "../../components/side-panel/stacked-page";

const CONVERSATION_SIDEBAR_TABS = ["agents", "files", "conversation", "trace"] as const;

export type ConversationSidebarTab = (typeof CONVERSATION_SIDEBAR_TABS)[number];

export function isConversationSidebarTab(value: unknown): value is ConversationSidebarTab {
  return CONVERSATION_SIDEBAR_TABS.includes(value as ConversationSidebarTab);
}

/**
 * The navigation state that opens a conversation with its context panel on a tab: a conversation's
 * « … » in the shell's list, which sits above the page holding the panel, hands it over this way.
 */
export function contextTabState(tab: ConversationSidebarTab): {
  contextTab: ConversationSidebarTab;
} {
  return { contextTab: tab };
}

/** The tab a navigation asks the context panel to open on ({@link contextTabState}), if any. */
export function readContextTab(state: unknown): ConversationSidebarTab | undefined {
  if (!state || typeof state !== "object" || !("contextTab" in state)) return undefined;
  const tab = (state as { contextTab?: unknown }).contextTab;
  return isConversationSidebarTab(tab) ? tab : undefined;
}

/** A page over a tab. */
export type PanelPage =
  /** A run, of any level. */
  | { kind: "agent"; id: string }
  | { kind: "file"; file: PanelFile }
  /**
   * A line of the Trace of run `runId`, or of the conversation's own (null). It leads to the
   * others, or to those of `among` alone.
   */
  | { kind: "line"; runId: string | null; id: string; among?: readonly string[] | undefined }
  | { kind: "access" };

export interface ConversationSidebarState {
  open: boolean;
  /** Over the whole page, thread included; the desktop's alone. */
  enlarged: boolean;
  /** Null: nobody chose, the panel opens on the first tab that holds something. */
  activeTab: ConversationSidebarTab | null;
  /** The pages open over the tab, the shown one last. */
  pages: readonly StackedPage<PanelPage>[];
  /** The page the reader is back from, until another opens. */
  leftPage: PanelPage | null;
  /** "See in the thread" looked for the shown page's item in the thread and did not find it. */
  revealMissed: boolean;
  /** The reply whose Trace was asked for, and how many were since the panel holds one. */
  reply: { id: string; opening: number } | null;
}

export type ConversationSidebarAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "enlarge"; enlarged: boolean }
  | { type: "select-tab"; tab: ConversationSidebarTab }
  /**
   * From inside the panel: over what it shows, whose title is `back`; a line in the place of another
   * of its Trace.
   */
  | ({ type: "open-page" } & StackedPage<PanelPage>)
  /** From the thread: over its own tab. */
  | { type: "show-page"; page: PanelPage }
  /** The conversation's Trace, on the reply of message `reply`. */
  | { type: "open-trace"; reply: string }
  /** To the first `left` pages; by default, the page shown alone goes. */
  | { type: "back"; left?: number }
  /** Another tab of agent `runId`'s page: the line read beside its Trace goes, and its mark. */
  | { type: "leave-trace"; runId: string }
  | { type: "revealed"; item: ThreadItem; found: boolean }
  | { type: "conversation-change" };

export const INITIAL_CONVERSATION_SIDEBAR_STATE: ConversationSidebarState = {
  open: false,
  enlarged: false,
  activeTab: null,
  pages: [],
  leftPage: null,
  revealMissed: false,
  reply: null,
};

/** No page open: the tab shows. */
const ON_TAB = { pages: [], leftPage: null, revealMissed: false } as const;

const TAB_OF: Record<PanelPage["kind"], ConversationSidebarTab> = {
  agent: "agents",
  file: "files",
  line: "trace",
  access: "conversation",
};

/**
 * The tab the panel opens on when nobody chose: the first that holds something, else Info, which
 * an unsaved conversation has alone. Null while a `count` that decides is not known
 * (undefined; null: it could not be read, and decides nothing).
 */
export function firstTab(
  tabs: readonly { id: ConversationSidebarTab; count: number | null | undefined }[],
  saved: boolean,
): ConversationSidebarTab | null {
  if (!saved) return "conversation";
  for (const { id, count } of tabs) {
    if (id === "conversation") break;
    if (count === undefined) return null;
    if (count) return id;
  }
  return "conversation";
}

/** The page of something the thread draws. */
export function threadItemPage({ kind, id }: ThreadItem): PanelPage {
  return kind === "run" ? { kind: "agent", id } : { kind: "line", runId: null, id };
}

const lineOf = (page: PanelPage | null, runId: string | null) =>
  page?.kind === "line" && page.runId === runId ? page.id : null;

/** The line whose page shows, of the Trace of run `runId`, or of the conversation's own (null). */
export const lineOver = (
  { pages }: ConversationSidebarState,
  runId: string | null,
): string | null => lineOf(shownPage(pages), runId);

/** The line that Trace marks: the one that shows, else the one the reader is back from (`lib/run-panel.ts`). */
export const lineRead = (state: ConversationSidebarState, runId: string | null): string | null =>
  lineOver(state, runId) ?? lineOf(state.leftPage, runId);

/** The reply the panel shows the Trace of, opened from under it. */
export const shownReply = (state: ConversationSidebarState): string | null =>
  state.open && state.activeTab === "trace" ? (state.reply?.id ?? null) : null;

/** The panel open on `page` alone. */
function showPage(state: ConversationSidebarState, page: PanelPage): ConversationSidebarState {
  return {
    ...state,
    open: true,
    activeTab: TAB_OF[page.kind],
    pages: [{ page }],
    leftPage: null,
    revealMissed: false,
    reply: null,
  };
}

/**
 * State behind the chat's context panel. Closing keeps the pages, so they stay drawn while the
 * panel slides out; the next opening drops them. A reveal that missed (the phone's sheet closed for
 * it) opens the panel again where it was, saying so.
 */
export function conversationSidebarReducer(
  state: ConversationSidebarState,
  action: ConversationSidebarAction,
): ConversationSidebarState {
  switch (action.type) {
    case "open":
      return state.open ? state : { ...state, ...ON_TAB, open: true };
    case "close":
      return { ...state, open: false, enlarged: false };
    case "enlarge":
      return { ...state, enlarged: action.enlarged };
    case "select-tab":
      return { ...state, ...ON_TAB, reply: null, open: true, activeTab: action.tab };
    case "open-page": {
      const { page, back } = action;
      const turns = page.kind === "line" && lineOver(state, page.runId) !== null;
      return {
        ...state,
        pages: turns ? turnedTo(state.pages, page) : [...state.pages, { page, back }],
        leftPage: null,
        revealMissed: false,
      };
    }
    case "open-trace":
      return {
        ...state,
        ...ON_TAB,
        open: true,
        activeTab: "trace",
        reply: { id: action.reply, opening: (state.reply?.opening ?? 0) + 1 },
      };
    case "show-page":
      return showPage(state, action.page);
    case "back":
      return {
        ...state,
        pages: state.pages.slice(0, action.left ?? -1),
        leftPage: shownPage(state.pages),
        revealMissed: false,
      };
    case "leave-trace": {
      const beside = lineOver(state, action.runId) !== null;
      const left = beside ? { pages: state.pages.slice(0, -1), revealMissed: false } : {};
      return { ...state, ...left, leftPage: null };
    }
    case "revealed": {
      if (action.found) return { ...state, revealMissed: false };
      const page = threadItemPage(action.item);
      const shown = shownPage(state.pages);
      const same =
        shown?.kind === page.kind && "id" in shown && "id" in page && shown.id === page.id;
      return {
        ...(same ? { ...state, open: true } : showPage(state, page)),
        revealMissed: true,
      };
    }
    case "conversation-change":
      // The thread is what was asked for: the panel no longer covers it.
      return { ...state, ...ON_TAB, reply: null, enlarged: false };
  }
}

/**
 * The object URL of the picked file a page of the stack draws, revoked once none does. A closed
 * panel still holds it: it stays drawn while the panel slides out.
 */
export function heldLocalUrl({ pages }: ConversationSidebarState): string | null {
  for (const { page } of pages) {
    if (page.kind === "file" && "local" in page.file) return page.file.url;
  }
  return null;
}
