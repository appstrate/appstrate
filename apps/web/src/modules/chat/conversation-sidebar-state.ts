// SPDX-License-Identifier: Apache-2.0

import type { ThreadItem } from "@appstrate/module-chat/ui";

const CONVERSATION_SIDEBAR_TABS = ["summary", "agents", "files", "tools", "info"] as const;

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

/**
 * Where a file shown over the Files tab was opened from, so closing it goes back there: the thread
 * (closing the file closes the panel), the tab's list, the summary, or an agent open in the Agents tab.
 */
export type SidebarOrigin = "thread" | "list" | "summary" | "agents";

/** What a list holds open. `above`: the agents over an agent, the conversation's own first. */
interface OpenItem extends ThreadItem {
  above?: readonly string[];
}

export interface ConversationSidebarState {
  expanded: boolean;
  activeTab: ConversationSidebarTab;
  /** The file shown over the Files tab, null when the tab shows its list. */
  selectedFile: SidebarFile | null;
  fileFrom: SidebarOrigin;
  /** The call (Tools list) or the agent (Agents list) held open, null when every line is folded. */
  selectedItem: OpenItem | null;
  /** Where the open agent was opened from, the latest last; empty: from its own line. */
  cameFrom: readonly (OpenItem | "summary")[];
  /** "See in the thread" looked for the open item in the thread and did not find it. */
  revealMissed: boolean;
  /** The Tools tab lists the lookups beside the actions. */
  showLookups: boolean;
}

export type ConversationSidebarAction =
  | { type: "toggle" }
  | { type: "select-tab"; tab: ConversationSidebarTab }
  | { type: "show-file"; file: SidebarFile; from?: SidebarOrigin }
  | { type: "close-file" }
  /** `from`: the summary, or the agent held open, which the way back then leads to. */
  | { type: "show-item"; item: OpenItem; from?: "summary" | "agent" }
  | { type: "close-item" }
  | { type: "back" }
  | { type: "revealed"; item: ThreadItem; found: boolean }
  | { type: "show-lookups"; show: boolean }
  | { type: "conversation-change" };

export const INITIAL_CONVERSATION_SIDEBAR_STATE: ConversationSidebarState = {
  expanded: false,
  activeTab: "summary",
  selectedFile: null,
  fileFrom: "thread",
  selectedItem: null,
  cameFrom: [],
  revealMissed: false,
  showLookups: false,
};

/** Every line folded, no reveal pending: what opening the panel or a tab starts from. */
const FOLDED = { selectedItem: null, cameFrom: [], revealMissed: false } as const;

/** The tab whose list holds an item: a call's in the Tools tab, an agent's in the Agents tab. */
const TAB_OF: Record<ThreadItem["kind"], ConversationSidebarTab> = { call: "tools", run: "agents" };

function showItem(
  state: ConversationSidebarState,
  item: OpenItem,
  cameFrom: ConversationSidebarState["cameFrom"] = [],
): ConversationSidebarState {
  return {
    ...state,
    expanded: true,
    activeTab: TAB_OF[item.kind],
    selectedItem: item,
    cameFrom,
    revealMissed: false,
  };
}

const lastOrigin = ({ cameFrom }: ConversationSidebarState): OpenItem | "summary" | undefined =>
  cameFrom[cameFrom.length - 1];

/**
 * State behind the chat's context panel. Collapsing keeps the shown file, so it stays drawn while
 * the panel slides out; the next opening drops it. A reveal that missed (the phone's sheet closed
 * for it) opens the panel again on the item, saying so.
 */
export function conversationSidebarReducer(
  state: ConversationSidebarState,
  action: ConversationSidebarAction,
): ConversationSidebarState {
  switch (action.type) {
    case "toggle":
      return state.expanded
        ? { ...state, expanded: false }
        : { ...state, ...FOLDED, expanded: true, selectedFile: null };
    case "select-tab":
      return { ...state, ...FOLDED, expanded: true, activeTab: action.tab, selectedFile: null };
    case "show-file":
      return {
        ...state,
        expanded: true,
        activeTab: "files",
        selectedFile: action.file,
        fileFrom: action.from ?? "thread",
      };
    case "close-file":
      return {
        ...state,
        selectedFile: null,
        ...(state.fileFrom === "thread" ? { expanded: false } : {}),
        ...(state.fileFrom === "summary" || state.fileFrom === "agents"
          ? { activeTab: state.fileFrom }
          : {}),
      };
    case "show-item":
      if (action.from === "summary") return showItem(state, action.item, ["summary"]);
      return action.from === "agent" && state.selectedItem
        ? showItem(state, action.item, [...state.cameFrom, state.selectedItem])
        : showItem(state, action.item);
    case "close-item":
      return { ...state, ...FOLDED };
    case "back": {
      const origin = lastOrigin(state);
      if (origin === undefined) return { ...state, ...FOLDED };
      return origin === "summary"
        ? { ...state, ...FOLDED, activeTab: "summary" }
        : showItem(state, origin, state.cameFrom.slice(0, -1));
    }
    case "revealed": {
      if (action.found) return { ...state, revealMissed: false };
      // Still the open one: it stays where it is, its way back with it.
      const held = state.selectedItem;
      const same = held?.kind === action.item.kind && held.id === action.item.id;
      return {
        ...(same ? showItem(state, held, state.cameFrom) : showItem(state, action.item)),
        revealMissed: true,
      };
    }
    case "show-lookups":
      return { ...state, showLookups: action.show };
    case "conversation-change":
      return { ...state, ...FOLDED, selectedFile: null };
  }
}

/** The file the panel shows over the Files tab, null while it shows a tab's content. */
export function shownFile(state: ConversationSidebarState): SidebarFile | null {
  return state.activeTab === "files" ? state.selectedFile : null;
}

/** The item its tab's list holds open, null while another tab shows or every line is folded. */
function openItem(state: ConversationSidebarState): OpenItem | null {
  const item = state.selectedItem;
  return item && state.activeTab === TAB_OF[item.kind] ? item : null;
}

/** The call the Tools list holds open, null while another tab shows or every line is folded. */
export function openToolCallId(state: ConversationSidebarState): string | null {
  const item = openItem(state);
  return item?.kind === "call" ? item.id : null;
}

/** The agent the Agents list holds open and those above it, null while another tab shows or every line is folded. */
export function openAgent(
  state: ConversationSidebarState,
): { id: string; above: readonly string[] } | null {
  const item = openItem(state);
  return item?.kind === "run" ? { id: item.id, above: item.above ?? [] } : null;
}

/** Where the way back of the open agent leads: the summary, an agent's id, or nowhere. */
export function openAgentOrigin(state: ConversationSidebarState): string | null {
  const origin = openAgent(state) ? lastOrigin(state) : undefined;
  return typeof origin === "object" ? origin.id : (origin ?? null);
}

/** Whether "See in the thread" missed the line of the call or the agent its list holds open. */
export function revealMissed(state: ConversationSidebarState): boolean {
  return openItem(state) !== null && state.revealMissed;
}

/**
 * The object URL of the picked file the panel holds, revoked once it holds another or none. A
 * collapsed panel still holds it: it stays drawn while the panel slides out.
 */
export function heldLocalUrl(state: ConversationSidebarState): string | null {
  return state.selectedFile && "local" in state.selectedFile ? state.selectedFile.url : null;
}
