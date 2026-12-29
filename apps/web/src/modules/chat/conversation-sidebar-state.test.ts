// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { shownPage } from "../../components/side-panel/stacked-page";
import {
  INITIAL_CONVERSATION_SIDEBAR_STATE,
  contextTabState,
  conversationSidebarReducer,
  firstTab,
  heldLocalUrl,
  leftLine,
  readContextTab,
  shownReply,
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
/** A line of the Trace of run `runId`, of the conversation's own by default. */
const line = (id: string, runId: string | null = null): PanelPage => ({ kind: "line", runId, id });
const show = (page: PanelPage): ConversationSidebarAction => ({ type: "show-page", page });
const open = (page: PanelPage, back?: string): ConversationSidebarAction => ({
  type: "open-page",
  page,
  back,
});
const pagesOf = ({ pages }: ConversationSidebarState) => pages.map(({ page }) => page);

describe("the context panel's state", () => {
  it("opens on a chosen tab, every page closed", () => {
    const state = after([show(line("c")), { type: "select-tab", tab: "files" }]);
    expect(state).toEqual({
      ...INITIAL_CONVERSATION_SIDEBAR_STATE,
      open: true,
      activeTab: "files",
    });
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
    expect(shownPage(once.pages)).toEqual(agent("b"));
    // The page under is the same one: it stays mounted as it was.
    expect(once.pages[1]).toBe(stacked.pages[1]);
    expect(after([{ type: "back" }, { type: "back" }], once)).toEqual(start);
  });

  it("shows what the thread opens over its own tab, in place of the pages open", () => {
    for (const [page, tab] of [
      [agent("a"), "agents"],
      [file("f"), "files"],
      [{ kind: "access" }, "conversation"],
      [line("c"), "trace"],
    ] as const) {
      const state = after([show(agent("z")), open(agent("y")), show(page)]);
      expect(state).toMatchObject({ open: true, activeTab: tab });
      expect(pagesOf(state)).toEqual([page]);
    }
  });

  it("turns the page of a line into another's, the way back as it was", () => {
    const state = after([
      { type: "select-tab", tab: "agents" },
      open(agent("a")),
      open({ ...line("c", "a"), among: ["c", "d"] } as PanelPage, "Agent A"),
      { type: "turn-page", id: "d" },
    ]);
    expect(state.pages.slice(1)).toEqual([
      { page: { kind: "line", runId: "a", id: "d", among: ["c", "d"] }, back: "Agent A" },
    ]);
    expect(leftLine(state, "a")).toEqual({ id: "d", turned: true });
    // Only the page of a line leads to others.
    const agents = after([show(agent("a"))]);
    expect(after([{ type: "turn-page", id: "d" }], agents)).toBe(agents);
  });

  it("knows the line left of each Trace, until another is opened", () => {
    const state = after([
      { type: "select-tab", tab: "trace" },
      open(line("c")),
      { type: "back" },
      open(agent("a")),
      open(line("x", "a")),
    ]);
    expect(leftLine(state, null)).toEqual({ id: "c", turned: false });
    expect(leftLine(state, "a")).toEqual({ id: "x", turned: false });
    expect(leftLine(state, "b")).toBeNull();
    // Shown from the thread, the Trace under it was never where the line is.
    expect(leftLine(after([show(line("c"))]), null)).toEqual({ id: "c", turned: true });
    for (const action of [
      { type: "select-tab", tab: "trace" },
      { type: "open-trace", reply: "msg_1" },
      { type: "conversation-change" },
    ] as const) {
      expect(leftLine(after([action], state), null)).toBeNull();
    }
  });

  it("opens the Trace on a reply, afresh each time, which is the one shown while its tab is", () => {
    const asked: ConversationSidebarAction = { type: "open-trace", reply: "msg_2" };
    const state = after([show(agent("a")), asked]);
    expect(state).toMatchObject({ open: true, activeTab: "trace", pages: [] });
    expect(shownReply(state)).toBe("msg_2");
    expect(after([asked], state).reply!.opening).not.toBe(state.reply!.opening);
    // Over a page of the Trace, it still is.
    expect(shownReply(after([open(line("c"))], state))).toBe("msg_2");
    for (const action of [
      { type: "close" },
      { type: "select-tab", tab: "trace" },
      { type: "conversation-change" },
      show(line("c")),
    ] as const) {
      expect(shownReply(after([action], state))).toBeNull();
    }
  });

  it("keeps its pages while it slides out, and opens again on the tab", () => {
    const collapsed = after([show(agent("a")), { type: "close" }]);
    expect(collapsed.open).toBe(false);
    expect(shownPage(collapsed.pages)).toEqual(agent("a"));
    expect(after([{ type: "open" }], collapsed)).toEqual({
      ...INITIAL_CONVERSATION_SIDEBAR_STATE,
      open: true,
      activeTab: "agents",
    });
  });

  it("stays as it is when asked to open again, or to close again", () => {
    const state = after([show(agent("a"))]);
    expect(after([{ type: "open" }], state)).toEqual(state);
    const closed = after([{ type: "close" }], state);
    expect(after([{ type: "close" }], closed)).toEqual(closed);
  });

  it("stays enlarged from tab to page, and no longer once closed or on another conversation", () => {
    const enlarged = after([{ type: "open" }, { type: "enlarge", enlarged: true }]);
    expect(enlarged).toMatchObject({ open: true, enlarged: true });
    const kept: ConversationSidebarAction[] = [
      { type: "select-tab", tab: "files" },
      { type: "open-trace", reply: "msg_1" },
      show(line("c")),
      open(agent("a")),
      { type: "back" },
    ];
    for (const action of kept) expect(after([action], enlarged).enlarged).toBe(true);
    const ended: ConversationSidebarAction[] = [
      { type: "enlarge", enlarged: false },
      { type: "close" },
      { type: "conversation-change" },
    ];
    for (const action of ended) expect(after([action], enlarged).enlarged).toBe(false);
  });

  it("closes the pages of the conversation left, the panel as it was", () => {
    const state = after([show(agent("a")), { type: "conversation-change" }]);
    expect(state).toEqual({
      ...INITIAL_CONVERSATION_SIDEBAR_STATE,
      open: true,
      activeTab: "agents",
    });
    expect(after([{ type: "conversation-change" }]).open).toBe(false);
  });

  it("leaves the panel as it is when the thread holds the line looked for", () => {
    const state = after([show(line("c")), { type: "close" }]);
    const item = { kind: "call", id: "c" } as const;
    expect(after([{ type: "revealed", item, found: true }], state)).toEqual(state);
  });

  it("opens again on the same pages, saying so, when the thread does not hold the line", () => {
    const state = after([
      { type: "select-tab", tab: "agents" },
      open(agent("a")),
      open(agent("b"), "Agent A"),
      { type: "close" },
    ]);
    const missed = after(
      [{ type: "revealed", item: { kind: "run", id: "b" }, found: false }],
      state,
    );
    expect(missed).toEqual({ ...state, open: true, revealMissed: true });
  });

  it("opens the item's own page when another one shows by then", () => {
    const missed = after([
      show(file("f")),
      { type: "revealed", item: { kind: "call", id: "c" }, found: false },
    ]);
    expect(pagesOf(missed)).toEqual([threadItemPage({ kind: "call", id: "c" })]);
    expect(missed).toMatchObject({ open: true, revealMissed: true });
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
    expect(after([{ type: "close" }, { type: "open" }], missed).revealMissed).toBe(false);
  });

  it("holds a picked file's object URL while a page draws it, collapsed or covered, and lets go after", () => {
    const local = new File(["x"], "x.txt");
    const shown = after([show({ kind: "file", file: { local, url: "blob:x" } })]);
    expect(heldLocalUrl(shown)).toBe("blob:x");
    expect(heldLocalUrl(after([{ type: "close" }], shown))).toBe("blob:x");
    expect(heldLocalUrl(after([open(agent("a"))], shown))).toBe("blob:x");
    expect(heldLocalUrl(after([{ type: "back" }], shown))).toBeNull();
    expect(heldLocalUrl(after([show(file("f"))], shown))).toBeNull();
  });
});

describe("the tab the panel opens on", () => {
  type Count = number | null | undefined;
  const first = (agents: Count, files: Count) =>
    firstTab(
      [
        { id: "agents", count: agents },
        { id: "files", count: files },
        { id: "conversation", count: undefined },
        { id: "trace", count: undefined },
      ],
      true,
    );

  it("is the first that holds something, else Info", () => {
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
