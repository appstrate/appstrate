// SPDX-License-Identifier: Apache-2.0

import type { ThreadItem } from "@appstrate/module-chat/ui";
import { toolItemId } from "@appstrate/ui/transcript/rows";
import type { PanelFile } from "../../components/side-panel/file-page";
import { shownPage, type StackedPage } from "../../components/side-panel/stacked-page";
import type { LeftLine } from "../../lib/run-trace";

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
   * A line of the Trace of run `runId`, or of the conversation's own (null). A call leads to the
   * others, or to those of `among` alone.
   */
  | { kind: "line"; runId: string | null; id: string; among?: readonly string[] | undefined }
  | { kind: "access" };

/** How {@link ConversationSidebarState.left} names a Trace. */
const traceKey = (runId: string | null) => runId ?? "";

export interface ConversationSidebarState {
  open: boolean;
  /** Over the whole page, thread included; the desktop's alone. */
  enlarged: boolean;
  /** Null: nobody chose, the panel opens on the first tab that holds something. */
  activeTab: ConversationSidebarTab | null;
  /** The pages open over the tab, the shown one last. */
  pages: readonly StackedPage<PanelPage>[];
  /** "See in the thread" looked for the shown page's item in the thread and did not find it. */
  revealMissed: boolean;
  /** The reply whose Trace was asked for, and how many were since the panel holds one. */
  reply: { id: string; opening: number } | null;
  /** By Trace ({@link leftLine}), the line whose page was last over it. */
  left: Readonly<Record<string, LeftLine>>;
}

export type ConversationSidebarAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "enlarge"; enlarged: boolean }
  | { type: "select-tab"; tab: ConversationSidebarTab }
  /** From inside the panel: over what it shows, whose title is `back`. `turned`: as {@link LeftLine}. */
  | ({ type: "open-page"; turned?: boolean | undefined } & StackedPage<PanelPage>)
  /** From the thread: over its own tab. */
  | { type: "show-page"; page: PanelPage }
  /** The page of a line gives its place to that of another. */
  | { type: "turn-page"; id: string }
  /** The conversation's Trace, on the reply of message `reply`. */
  | { type: "open-trace"; reply: string }
  | { type: "back" }
  | { type: "revealed"; item: ThreadItem; found: boolean }
  | { type: "conversation-change" };

export const INITIAL_CONVERSATION_SIDEBAR_STATE: ConversationSidebarState = {
  open: false,
  enlarged: false,
  activeTab: null,
  pages: [],
  revealMissed: false,
  reply: null,
  left: {},
};

/** No page open: the tab shows. */
const ON_TAB = { pages: [], revealMissed: false } as const;
/** The Trace starts afresh. */
const FRESH_TRACE = { reply: null, left: {} } as const;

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
  return kind === "run" ? { kind: "agent", id } : { kind: "line", runId: null, id: toolItemId(id) };
}

/** The line whose page was last over the Trace of run `runId`, or of the conversation (null). */
export const leftLine = ({ left }: ConversationSidebarState, runId: string | null): LeftLine =>
  left[traceKey(runId)] ?? null;

/** The reply the panel shows the Trace of, opened from under it. */
export const shownReply = (state: ConversationSidebarState): string | null =>
  state.open && state.activeTab === "trace" ? (state.reply?.id ?? null) : null;

/** `left` once the page of a line is over its Trace. */
const leaving = (
  { left }: ConversationSidebarState,
  page: PanelPage,
  turned: boolean,
): ConversationSidebarState["left"] =>
  page.kind === "line" ? { ...left, [traceKey(page.runId)]: { id: page.id, turned } } : left;

/** The panel open on `page` alone. The Trace under a call's opens where the call is. */
function showPage(state: ConversationSidebarState, page: PanelPage): ConversationSidebarState {
  return {
    ...state,
    open: true,
    activeTab: TAB_OF[page.kind],
    pages: [{ page }],
    revealMissed: false,
    reply: null,
    left: leaving(state, page, true),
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
      return { ...state, ...ON_TAB, ...FRESH_TRACE, open: true, activeTab: action.tab };
    case "open-page":
      return {
        ...state,
        pages: [...state.pages, { page: action.page, back: action.back }],
        revealMissed: false,
        left: leaving(state, action.page, action.turned ?? false),
      };
    case "turn-page": {
      const shown = state.pages[state.pages.length - 1];
      if (shown?.page.kind !== "line") return state;
      const page = { ...shown.page, id: action.id };
      return {
        ...state,
        pages: [...state.pages.slice(0, -1), { ...shown, page }],
        revealMissed: false,
        left: leaving(state, page, true),
      };
    }
    case "open-trace":
      return {
        ...state,
        ...ON_TAB,
        open: true,
        activeTab: "trace",
        reply: { id: action.reply, opening: (state.reply?.opening ?? 0) + 1 },
        left: {},
      };
    case "show-page":
      return showPage(state, action.page);
    case "back":
      return { ...state, pages: state.pages.slice(0, -1), revealMissed: false };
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
      return { ...state, ...ON_TAB, ...FRESH_TRACE, enlarged: false };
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
