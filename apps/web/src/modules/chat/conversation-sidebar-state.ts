// SPDX-License-Identifier: Apache-2.0

import type { ThreadItem } from "@appstrate/module-chat/ui";
import type { StackedPage } from "../../components/side-panel/panel-content";

const CONVERSATION_SIDEBAR_TABS = ["agents", "files", "conversation"] as const;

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

export interface StoredSidebarFile {
  id: string;
  name: string;
  /** The file's space when it is not the working one (a conversation's file elsewhere). */
  spaceId?: string;
}

/** A file picked in the composer, not yet sent: the browser's copy behind an object URL. */
export interface LocalSidebarFile {
  local: File;
  url: string;
}

export type SidebarFile = StoredSidebarFile | LocalSidebarFile;

/** A page over a tab. */
export type PanelPage =
  /** A run, of any level. */
  | { kind: "agent"; id: string }
  | { kind: "file"; file: SidebarFile }
  /** The assistant's calls. */
  | { kind: "calls" }
  | { kind: "call"; id: string }
  | { kind: "access" };

export interface ConversationSidebarState {
  expanded: boolean;
  /** Over the whole page, thread included; the desktop's alone. */
  enlarged: boolean;
  /** Null: nobody chose, the panel opens on the first tab that holds something. */
  activeTab: ConversationSidebarTab | null;
  /** The pages open over the tab, the shown one last. */
  pages: readonly StackedPage<PanelPage>[];
  /** "See in the thread" looked for the shown page's item in the thread and did not find it. */
  revealMissed: boolean;
}

export type ConversationSidebarAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "enlarge"; enlarged: boolean }
  | { type: "select-tab"; tab: ConversationSidebarTab }
  /** From inside the panel: over what it shows, whose title is `back`. */
  | ({ type: "open-page" } & StackedPage<PanelPage>)
  /** From the thread: over its own tab. */
  | { type: "show-page"; page: PanelPage }
  | { type: "back" }
  | { type: "revealed"; item: ThreadItem; found: boolean }
  | { type: "conversation-change" };

export const INITIAL_CONVERSATION_SIDEBAR_STATE: ConversationSidebarState = {
  expanded: false,
  enlarged: false,
  activeTab: null,
  pages: [],
  revealMissed: false,
};

/** No page open: the tab shows. */
const ON_TAB = { pages: [], revealMissed: false } as const;

const TAB_OF: Record<PanelPage["kind"], ConversationSidebarTab> = {
  agent: "agents",
  file: "files",
  calls: "conversation",
  call: "conversation",
  access: "conversation",
};

/**
 * The tab the panel opens on when nobody chose: the first that holds something, else Conversation,
 * which an unsaved conversation has alone. Null while a `count` that decides is not known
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
  return { kind: kind === "run" ? "agent" : "call", id };
}

/** The panel open on `page` alone, a call over the list of calls. */
function showPage(state: ConversationSidebarState, page: PanelPage): ConversationSidebarState {
  return {
    ...state,
    expanded: true,
    activeTab: TAB_OF[page.kind],
    pages: page.kind === "call" ? [{ page: { kind: "calls" } }, { page }] : [{ page }],
    revealMissed: false,
  };
}

/**
 * State behind the chat's context panel. Collapsing keeps the pages, so they stay drawn while the
 * panel slides out; the next opening drops them. A reveal that missed (the phone's sheet closed for
 * it) opens the panel again where it was, saying so.
 */
export function conversationSidebarReducer(
  state: ConversationSidebarState,
  action: ConversationSidebarAction,
): ConversationSidebarState {
  switch (action.type) {
    case "open":
      return state.expanded ? state : { ...state, ...ON_TAB, expanded: true };
    case "close":
      return { ...state, expanded: false, enlarged: false };
    case "enlarge":
      return { ...state, enlarged: action.enlarged };
    case "select-tab":
      return { ...state, ...ON_TAB, expanded: true, activeTab: action.tab };
    case "open-page":
      return {
        ...state,
        pages: [...state.pages, { page: action.page, back: action.back }],
        revealMissed: false,
      };
    case "show-page":
      return showPage(state, action.page);
    case "back":
      return { ...state, pages: state.pages.slice(0, -1), revealMissed: false };
    case "revealed": {
      if (action.found) return { ...state, revealMissed: false };
      const page = threadItemPage(action.item);
      const shown = shownPage(state);
      const same = shown?.kind === page.kind && "id" in shown && shown.id === action.item.id;
      return {
        ...(same ? { ...state, expanded: true } : showPage(state, page)),
        revealMissed: true,
      };
    }
    case "conversation-change":
      // The thread is what was asked for: the panel no longer covers it.
      return { ...state, ...ON_TAB, enlarged: false };
  }
}

/** The page the panel shows, null while it shows a tab. */
export function shownPage({ pages }: ConversationSidebarState): PanelPage | null {
  return pages[pages.length - 1]?.page ?? null;
}

/**
 * The object URL of the picked file a page of the stack draws, revoked once none does. A collapsed
 * panel still holds it: it stays drawn while the panel slides out.
 */
export function heldLocalUrl({ pages }: ConversationSidebarState): string | null {
  for (const { page } of pages) {
    if (page.kind === "file" && "local" in page.file) return page.file.url;
  }
  return null;
}
