// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  INITIAL_CONVERSATION_SIDEBAR_STATE,
  conversationSidebarReducer,
  heldLocalUrl,
  openAgent,
  openAgentOrigin,
  openToolCallId,
  contextTabState,
  readContextTab,
  revealMissed,
  shownFile,
  type ConversationSidebarAction,
  type ConversationSidebarState,
} from "./conversation-sidebar-state";

const file = (id: string) => ({ id, name: `${id}.md` });
const openAgentId = (state: ConversationSidebarState) => openAgent(state)?.id ?? null;

describe("conversation sidebar state", () => {
  it("starts collapsed until context is explicitly requested", () => {
    expect(INITIAL_CONVERSATION_SIDEBAR_STATE.expanded).toBe(false);
  });

  it("shows every file in the Files tab", () => {
    const first = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
    });
    const second = conversationSidebarReducer(first, {
      type: "show-file",
      file: file("file_b"),
    });

    expect(second).toMatchObject({
      expanded: true,
      activeTab: "files",
      selectedFile: file("file_b"),
    });
  });

  it("collapses without discarding the selected file", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
    });
    const collapsed = conversationSidebarReducer(open, { type: "toggle" });

    expect(collapsed.expanded).toBe(false);
    expect(collapsed.selectedFile).toEqual(file("file_a"));
  });

  it("reopens on the tabs, never on the file shown before it collapsed", () => {
    const shown = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
    });
    const collapsed = conversationSidebarReducer(shown, { type: "toggle" });

    expect(conversationSidebarReducer(collapsed, { type: "toggle" })).toMatchObject({
      expanded: true,
      activeTab: "files",
      selectedFile: null,
    });
  });

  it("reopens the panel on a header tab, showing that tab's own content", () => {
    const collapsed: ConversationSidebarState = {
      ...INITIAL_CONVERSATION_SIDEBAR_STATE,
      expanded: false,
      selectedFile: file("file_a"),
    };

    expect(
      conversationSidebarReducer(collapsed, { type: "select-tab", tab: "files" }),
    ).toMatchObject({ expanded: true, activeTab: "files", selectedFile: null });
  });

  it("opens the Info tab, dropping a file or call shown over another tab", () => {
    const shown = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_a" },
    });
    const info = conversationSidebarReducer(shown, { type: "select-tab", tab: "info" });
    expect(info).toMatchObject({ expanded: true, activeTab: "info", selectedFile: null });
    expect(openToolCallId(info)).toBeNull();
  });

  it("clears the shown file on navigation but keeps the user's panel layout", () => {
    const state: ConversationSidebarState = {
      ...INITIAL_CONVERSATION_SIDEBAR_STATE,
      expanded: false,
      activeTab: "agents",
      selectedFile: file("file_a"),
      showLookups: true,
    };

    expect(conversationSidebarReducer(state, { type: "conversation-change" })).toEqual({
      ...state,
      selectedFile: null,
    });
  });

  it("closes a file opened from the list back to the list, and one from the thread closes the panel", () => {
    const fromList = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
      from: "list",
    });
    expect(conversationSidebarReducer(fromList, { type: "close-file" })).toMatchObject({
      expanded: true,
      activeTab: "files",
      selectedFile: null,
    });

    const fromThread = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
    });
    expect(conversationSidebarReducer(fromThread, { type: "close-file" })).toMatchObject({
      expanded: false,
    });
  });

  it("closes a file opened from the summary back to the summary", () => {
    const fromSummary = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
      from: "summary",
    });
    expect(shownFile(fromSummary)).toEqual(file("file_a"));
    expect(conversationSidebarReducer(fromSummary, { type: "close-file" })).toMatchObject({
      expanded: true,
      activeTab: "summary",
      selectedFile: null,
    });
  });

  it("closes a file opened from an open run back to the Agents tab, the agent still open", () => {
    const run = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    const fromRun = conversationSidebarReducer(run, {
      type: "show-file",
      file: file("file_a"),
      from: "agents",
    });
    expect(shownFile(fromRun)).toEqual(file("file_a"));
    const back = conversationSidebarReducer(fromRun, { type: "close-file" });
    expect(back).toMatchObject({ expanded: true, activeTab: "agents", selectedFile: null });
    expect(openAgentId(back)).toBe("run_1");
  });

  it("holds a picked file's object URL while it shows, collapsed included, and lets go after", () => {
    const picked = {
      local: new File(["# hi"], "notes.md", { type: "text/markdown" }),
      url: "blob:x",
    };
    const shown = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: picked,
    });
    expect(shown).toMatchObject({ expanded: true, activeTab: "files", selectedFile: picked });
    expect(heldLocalUrl(shown)).toBe("blob:x");

    // Still drawn while the panel slides out.
    const collapsed = conversationSidebarReducer(shown, { type: "toggle" });
    expect(heldLocalUrl(collapsed)).toBe("blob:x");
    expect(heldLocalUrl(conversationSidebarReducer(collapsed, { type: "toggle" }))).toBeNull();

    expect(heldLocalUrl(conversationSidebarReducer(shown, { type: "close-file" }))).toBeNull();
    const replaced = conversationSidebarReducer(shown, { type: "show-file", file: file("file_a") });
    expect(heldLocalUrl(replaced)).toBeNull();
  });

  it("shows a file only over the Files tab", () => {
    const withFile = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-file",
      file: file("file_a"),
    });
    expect(shownFile(withFile)).toEqual(file("file_a"));
    expect(shownFile({ ...withFile, activeTab: "summary" })).toBeNull();
    expect(shownFile(conversationSidebarReducer(withFile, { type: "close-file" }))).toBeNull();
  });
});

describe("conversation sidebar tool calls", () => {
  it("opens a call on its line of the Tools tab and folds it back, the list staying", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    expect(open).toMatchObject({ expanded: true, activeTab: "tools" });
    expect(openToolCallId(open)).toBe("call_1");

    const folded = conversationSidebarReducer(open, { type: "close-item" });
    expect(folded).toMatchObject({ expanded: true, activeTab: "tools" });
    expect(openToolCallId(folded)).toBeNull();
  });

  it("opens a call from the summary expanded in the Tools list, one call at a time", () => {
    const onSummary = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "select-tab",
      tab: "summary",
    });
    const fromSummary = conversationSidebarReducer(onSummary, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    expect(fromSummary).toMatchObject({ expanded: true, activeTab: "tools" });
    expect(openToolCallId(fromSummary)).toBe("call_1");

    // Folding it stays on the list it opened on.
    expect(conversationSidebarReducer(fromSummary, { type: "close-item" }).activeTab).toBe("tools");

    // Opening another folds the first.
    const other = conversationSidebarReducer(fromSummary, {
      type: "show-item",
      item: { kind: "call", id: "call_2" },
    });
    expect(openToolCallId(other)).toBe("call_2");
  });

  it("holds the open call only while the Tools tab shows", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    expect(openToolCallId({ ...open, activeTab: "summary" })).toBeNull();
  });

  it("keeps the lookups' switch through an open call, a tab choice and a reopening", () => {
    const shown = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-lookups",
      show: true,
    });
    expect(shown.showLookups).toBe(true);
    const open = conversationSidebarReducer(shown, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    const folded = conversationSidebarReducer(open, { type: "close-item" });
    expect(folded.showLookups).toBe(true);
    const elsewhere = conversationSidebarReducer(folded, { type: "select-tab", tab: "summary" });
    const reopened = conversationSidebarReducer(
      conversationSidebarReducer(elsewhere, { type: "toggle" }),
      { type: "toggle" },
    );
    expect(reopened.showLookups).toBe(true);
    expect(
      conversationSidebarReducer(reopened, { type: "show-lookups", show: false }).showLookups,
    ).toBe(false);
  });

  it("folds the open call on a tab choice, a reopening and a conversation change", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    const tab = conversationSidebarReducer(open, { type: "select-tab", tab: "tools" });
    expect(openToolCallId(tab)).toBeNull();

    const closed = conversationSidebarReducer(open, { type: "toggle" });
    expect(openToolCallId(closed)).toBe("call_1");
    expect(openToolCallId(conversationSidebarReducer(closed, { type: "toggle" }))).toBeNull();

    const changed = conversationSidebarReducer(open, { type: "conversation-change" });
    expect(openToolCallId(changed)).toBeNull();
  });

  it("leaves the panel as it is when the thread holds the call's line", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    // The phone's sheet closed to show the line, and the line was there.
    const closed = conversationSidebarReducer(open, { type: "toggle" });
    const found = conversationSidebarReducer(closed, {
      type: "revealed",
      item: { kind: "call", id: "call_1" },
      found: true,
    });
    expect(found.expanded).toBe(false);
    expect(revealMissed(found)).toBe(false);
  });

  it("opens again on the Tools list, the call open and saying so, when the thread does not hold its line", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    const closed = conversationSidebarReducer(open, { type: "toggle" });
    const missed = conversationSidebarReducer(closed, {
      type: "revealed",
      item: { kind: "call", id: "call_1" },
      found: false,
    });
    expect(missed).toMatchObject({ expanded: true, activeTab: "tools" });
    expect(openToolCallId(missed)).toBe("call_1");
    expect(revealMissed(missed)).toBe(true);

    // Another call, or the call folded, no longer carry the miss.
    const other = conversationSidebarReducer(missed, {
      type: "show-item",
      item: { kind: "call", id: "call_2" },
    });
    expect(revealMissed(other)).toBe(false);
    expect(revealMissed(conversationSidebarReducer(missed, { type: "close-item" }))).toBe(false);
  });
});

describe("conversation sidebar agents", () => {
  it("opens an agent on its line of the Agents tab and folds it back", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    expect(open).toMatchObject({ expanded: true, activeTab: "agents" });
    expect(openAgentId(open)).toBe("run_1");

    // Opening another folds the first.
    const other = conversationSidebarReducer(open, {
      type: "show-item",
      item: { kind: "run", id: "run_2" },
    });
    expect(openAgentId(other)).toBe("run_2");

    const folded = conversationSidebarReducer(other, { type: "close-item" });
    expect(folded).toMatchObject({ expanded: true, activeTab: "agents" });
    expect(openAgentId(folded)).toBeNull();
  });

  it("holds the open agent only while the Agents tab shows, apart from the open call", () => {
    const run = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    expect(openAgentId({ ...run, activeTab: "tools" })).toBeNull();
    const call = conversationSidebarReducer(run, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    expect(openToolCallId(call)).toBe("call_1");
    expect(openAgentId(call)).toBeNull();
  });

  it("folds the open agent on a tab choice, a reopening and a conversation change", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    expect(
      openAgentId(conversationSidebarReducer(open, { type: "select-tab", tab: "agents" })),
    ).toBe(null);
    const closed = conversationSidebarReducer(open, { type: "toggle" });
    expect(openAgentId(closed)).toBe("run_1");
    expect(openAgentId(conversationSidebarReducer(closed, { type: "toggle" }))).toBeNull();
    expect(
      openAgentId(conversationSidebarReducer(open, { type: "conversation-change" })),
    ).toBeNull();
  });

  it("goes back up the agents an agent was opened from, then to where the first one was", () => {
    const steps: ConversationSidebarAction[] = [
      { type: "show-item", item: { kind: "run", id: "lead" }, from: "summary" },
      { type: "show-item", item: { kind: "run", id: "child", above: ["lead"] }, from: "agent" },
      {
        type: "show-item",
        item: { kind: "run", id: "grandchild", above: ["lead", "child"] },
        from: "agent",
      },
    ];
    const deep = steps.reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE);
    expect(openAgent(deep)).toEqual({ id: "grandchild", above: ["lead", "child"] });
    expect(openAgentOrigin(deep)).toBe("child");

    const child = conversationSidebarReducer(deep, { type: "back" });
    expect(openAgent(child)).toEqual({ id: "child", above: ["lead"] });
    const lead = conversationSidebarReducer(child, { type: "back" });
    expect(openAgentId(lead)).toBe("lead");
    expect(openAgentOrigin(lead)).toBe("summary");
    expect(conversationSidebarReducer(lead, { type: "back" })).toMatchObject({
      expanded: true,
      activeTab: "summary",
      selectedItem: null,
      cameFrom: [],
    });
  });

  it("has nowhere to go back to for an agent opened on its own line", () => {
    const fromLead = [
      { type: "show-item", item: { kind: "run", id: "lead" }, from: "summary" },
      { type: "show-item", item: { kind: "run", id: "other" } },
    ] satisfies ConversationSidebarAction[];
    const other = fromLead.reduce<ConversationSidebarState>(
      conversationSidebarReducer,
      INITIAL_CONVERSATION_SIDEBAR_STATE,
    );
    expect(openAgentId(other)).toBe("other");
    expect(openAgentOrigin(other)).toBeNull();
    expect(openAgentId(conversationSidebarReducer(other, { type: "back" }))).toBeNull();
  });

  it("keeps the way back through a file opened from the agent, and drops it with the agent", () => {
    const steps: ConversationSidebarAction[] = [
      { type: "show-item", item: { kind: "run", id: "lead" }, from: "summary" },
      { type: "show-file", file: file("file_a"), from: "agents" },
      { type: "close-file" },
    ];
    const back = steps.reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE);
    expect(openAgentOrigin(back)).toBe("summary");
    expect(conversationSidebarReducer(back, { type: "close-item" }).cameFrom).toEqual([]);
  });

  it("opens again on the Agents list, the agent open and saying so, when the thread does not hold its line", () => {
    const open = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    const closed = conversationSidebarReducer(open, { type: "toggle" });
    const found = conversationSidebarReducer(closed, {
      type: "revealed",
      item: { kind: "run", id: "run_1" },
      found: true,
    });
    expect(found.expanded).toBe(false);

    const missed = conversationSidebarReducer(closed, {
      type: "revealed",
      item: { kind: "run", id: "run_1" },
      found: false,
    });
    expect(missed).toMatchObject({ expanded: true, activeTab: "agents" });
    expect(openAgentId(missed)).toBe("run_1");
    expect(revealMissed(missed)).toBe(true);
    expect(revealMissed(conversationSidebarReducer(missed, { type: "close-item" }))).toBe(false);
  });

  it("keeps the way back of an open agent the thread does not hold, and those above it", () => {
    const steps: ConversationSidebarAction[] = [
      { type: "show-item", item: { kind: "run", id: "lead" }, from: "summary" },
      { type: "show-item", item: { kind: "run", id: "child", above: ["lead"] }, from: "agent" },
    ];
    const missedOn = (id: string, held: ConversationSidebarState) =>
      conversationSidebarReducer(held, {
        type: "revealed",
        item: { kind: "run", id },
        found: false,
      });
    const lead = missedOn(
      "lead",
      conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, steps[0]!),
    );
    expect(revealMissed(lead)).toBe(true);
    expect(openAgentOrigin(lead)).toBe("summary");
    const child = steps.reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE);
    expect(openAgent(missedOn("child", child))).toEqual({ id: "child", above: ["lead"] });
    expect(openAgentOrigin(missedOn("child", child))).toBe("lead");
    // Another one than the open one was not opened from there.
    expect(openAgentOrigin(missedOn("other", child))).toBeNull();
  });
});

describe("conversation sidebar items", () => {
  it("holds one item open at a time, a call or an agent, each on its own tab", () => {
    const call = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_1" },
    });
    const run = conversationSidebarReducer(call, {
      type: "show-item",
      item: { kind: "run", id: "run_1" },
    });
    expect(run).toMatchObject({ expanded: true, activeTab: "agents" });
    expect(openAgentId(run)).toBe("run_1");
    // The agent took the call's place: back on the Tools tab, no call is open.
    expect(openToolCallId({ ...run, activeTab: "tools" })).toBeNull();
    expect(revealMissed({ ...run, activeTab: "tools", revealMissed: true })).toBe(false);
  });
});

describe("context tab handed over by a navigation", () => {
  it("reads back the tab it was given", () => {
    expect(readContextTab(contextTabState("agents"))).toBe("agents");
  });

  it("ignores a state without a known tab", () => {
    expect(readContextTab(null)).toBeUndefined();
    expect(readContextTab({ composerDraft: "Bonjour" })).toBeUndefined();
    expect(readContextTab({ contextTab: "preview" })).toBeUndefined();
  });
});
