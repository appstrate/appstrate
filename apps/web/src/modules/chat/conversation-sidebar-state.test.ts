// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  INITIAL_CONVERSATION_SIDEBAR_STATE,
  contextTabState,
  conversationSidebarReducer,
  firstTab,
  heldLocalUrl,
  readContextTab,
  shownPage,
  threadItemPage,
  type ConversationSidebarAction,
  type ConversationSidebarState,
  type PanelPage,
} from "./conversation-sidebar-state";

const after = (
  actions: ConversationSidebarAction[],
  from: ConversationSidebarState = INITIAL_CONVERSATION_SIDEBAR_STATE,
) => actions.reduce(conversationSidebarReducer, from);

const agent = (id: string): PanelPage => ({ kind: "agent", id });
const file = (id: string): PanelPage => ({ kind: "file", file: { id, name: `${id}.md` } });
const call = (id: string): PanelPage => ({ kind: "call", id });
const CALLS: PanelPage = { kind: "calls" };
const show = (page: PanelPage): ConversationSidebarAction => ({ type: "show-page", page });
const open = (page: PanelPage, back?: string): ConversationSidebarAction => ({
  type: "open-page",
  page,
  back,
});
const pagesOf = ({ pages }: ConversationSidebarState) => pages.map(({ page }) => page);

describe("the context panel's state", () => {
  it("starts collapsed, on no chosen tab", () => {
    expect(INITIAL_CONVERSATION_SIDEBAR_STATE).toEqual({
      expanded: false,
      activeTab: null,
      pages: [],
      revealMissed: false,
    });
    expect(shownPage(INITIAL_CONVERSATION_SIDEBAR_STATE)).toBeNull();
  });

  it("opens on a chosen tab, every page closed", () => {
    const state = after([show(agent("a")), { type: "select-tab", tab: "files" }]);
    expect(state).toEqual({ expanded: true, activeTab: "files", pages: [], revealMissed: false });
  });

  it("stacks the pages opened from inside, each naming what is under it, and goes back one by one", () => {
    const start = after([{ type: "select-tab", tab: "agents" }]);
    const stacked = after(
      [open(agent("a")), open(agent("b"), "Agent A"), open(file("f"), "B")],
      start,
    );
    expect(stacked.activeTab).toBe("agents");
    expect(stacked.pages).toEqual([
      { page: agent("a"), back: undefined },
      { page: agent("b"), back: "Agent A" },
      { page: file("f"), back: "B" },
    ]);
    const once = after([{ type: "back" }], stacked);
    expect(shownPage(once)).toEqual(agent("b"));
    // The page under is the same one: it stays mounted as it was.
    expect(once.pages[1]).toBe(stacked.pages[1]);
    expect(after([{ type: "back" }, { type: "back" }], once)).toEqual(start);
  });

  it("shows what the thread opens over its own tab, in place of the pages open", () => {
    for (const [page, tab] of [
      [agent("a"), "agents"],
      [file("f"), "files"],
      [{ kind: "access" }, "conversation"],
    ] as const) {
      const state = after([show(agent("z")), open(agent("y")), show(page)]);
      expect(state).toMatchObject({ expanded: true, activeTab: tab });
      expect(pagesOf(state)).toEqual([page]);
    }
  });

  it("shows a call of the thread over the list of calls", () => {
    const state = after([show(call("c"))]);
    expect(state.activeTab).toBe("conversation");
    expect(pagesOf(state)).toEqual([CALLS, call("c")]);
    expect(shownPage(after([{ type: "back" }], state))).toEqual(CALLS);
  });

  it("names the page of a thread item", () => {
    expect(threadItemPage({ kind: "run", id: "a" })).toEqual(agent("a"));
    expect(threadItemPage({ kind: "call", id: "c" })).toEqual(call("c"));
  });

  it("keeps its pages while it slides out, and opens again on the tab", () => {
    const collapsed = after([show(agent("a")), { type: "toggle" }]);
    expect(collapsed.expanded).toBe(false);
    expect(shownPage(collapsed)).toEqual(agent("a"));
    expect(after([{ type: "toggle" }], collapsed)).toEqual({
      expanded: true,
      activeTab: "agents",
      pages: [],
      revealMissed: false,
    });
  });

  it("closes the pages of the conversation left, the panel as it was", () => {
    const state = after([show(agent("a")), { type: "conversation-change" }]);
    expect(state).toEqual({ expanded: true, activeTab: "agents", pages: [], revealMissed: false });
    expect(after([{ type: "conversation-change" }]).expanded).toBe(false);
  });

  it("leaves the panel as it is when the thread holds the line looked for", () => {
    const state = after([show(call("c")), { type: "toggle" }]);
    const item = { kind: "call", id: "c" } as const;
    expect(after([{ type: "revealed", item, found: true }], state)).toEqual(state);
  });

  it("opens again on the same pages, saying so, when the thread does not hold the line", () => {
    const state = after([
      { type: "select-tab", tab: "agents" },
      open(agent("a")),
      open(agent("b"), "Agent A"),
      { type: "toggle" },
    ]);
    const missed = after(
      [{ type: "revealed", item: { kind: "run", id: "b" }, found: false }],
      state,
    );
    expect(missed).toEqual({ ...state, expanded: true, revealMissed: true });
  });

  it("opens the item's own page when another one shows by then", () => {
    const missed = after([
      show(file("f")),
      { type: "revealed", item: { kind: "call", id: "c" }, found: false },
    ]);
    expect(pagesOf(missed)).toEqual([CALLS, call("c")]);
    expect(missed).toMatchObject({ expanded: true, revealMissed: true });
  });

  it("drops the note of a missed line with whatever is done next", () => {
    const missed = after([
      show(agent("a")),
      { type: "revealed", item: { kind: "run", id: "a" }, found: false },
    ]);
    const next: ConversationSidebarAction[] = [
      open(agent("b")),
      show(agent("b")),
      { type: "back" },
      { type: "select-tab", tab: "files" },
      { type: "conversation-change" },
      { type: "revealed", item: { kind: "run", id: "a" }, found: true },
    ];
    for (const action of next) expect(after([action], missed).revealMissed).toBe(false);
    expect(after([{ type: "toggle" }, { type: "toggle" }], missed).revealMissed).toBe(false);
  });

  it("holds a picked file's object URL while a page draws it, collapsed or covered, and lets go after", () => {
    const local = new File(["x"], "x.txt");
    const shown = after([show({ kind: "file", file: { local, url: "blob:x" } })]);
    expect(heldLocalUrl(shown)).toBe("blob:x");
    expect(heldLocalUrl(after([{ type: "toggle" }], shown))).toBe("blob:x");
    expect(heldLocalUrl(after([open(agent("a"))], shown))).toBe("blob:x");
    expect(heldLocalUrl(after([{ type: "back" }], shown))).toBeNull();
    expect(heldLocalUrl(after([show(file("f"))], shown))).toBeNull();
  });
});

describe("the tab the panel opens on", () => {
  type Count = number | null | undefined;
  const first = (agents: Count, files: Count, saved = true) =>
    firstTab(
      [
        { id: "agents", count: agents },
        { id: "files", count: files },
        { id: "conversation", count: undefined },
      ],
      saved,
    );

  it("is the first that holds something, else Conversation", () => {
    expect(first(2, 3)).toBe("agents");
    expect(first(0, 3)).toBe("files");
    expect(first(0, 0)).toBe("conversation");
  });

  it("waits for the counts that decide, and for those alone", () => {
    expect(first(undefined, undefined)).toBeNull();
    expect(first(undefined, 3)).toBeNull();
    expect(first(0, undefined)).toBeNull();
    expect(first(2, undefined)).toBe("agents");
  });

  it("passes over a list that could not be read", () => {
    expect(first(null, 3)).toBe("files");
    expect(first(null, null)).toBe("conversation");
  });

  it("is Conversation for one not saved yet, at once", () => {
    expect(first(undefined, undefined, false)).toBe("conversation");
  });

  it("is never one the reader may not read", () => {
    const conversation = { id: "conversation", count: undefined } as const;
    expect(firstTab([{ id: "files", count: 3 }, conversation], true)).toBe("files");
    expect(firstTab([conversation], true)).toBe("conversation");
  });
});

describe("the tab a navigation asks for", () => {
  it("reads back the tab it was given", () => {
    expect(readContextTab(contextTabState("agents"))).toBe("agents");
  });

  it("ignores a state without a known tab", () => {
    expect(readContextTab(null)).toBeUndefined();
    expect(readContextTab({ composerDraft: "Bonjour" })).toBeUndefined();
    expect(readContextTab({ contextTab: "preview" })).toBeUndefined();
  });
});
