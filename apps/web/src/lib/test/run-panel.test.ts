// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { shownPage } from "../../components/side-panel/stacked-page.ts";
import {
  initialRunPanel,
  namedTab,
  runPanelReducer,
  tabAddress,
  type RunPanelAction,
  type RunPanelPage,
  type RunPanelState,
} from "../run-panel.ts";

describe("the tab of an address", () => {
  it.each([
    ["", "", null],
    ["", "#trace", "trace"],
    ["", "#results", "results"],
    ["", "#overview", "overview"],
    ["?entry=5", "", "trace"],
    ["?entry=5", "#results", "results"],
    ["?turns=1", "", "overview"],
    ["?notification=n", "", null],
    ["", "#elsewhere", null],
    ["", "#anything", null],
  ] as const)("%p %p names %p", (search, hash, tab) => {
    expect(namedTab({ search, hash })).toBe(tab);
  });

  it.each([
    ["results", undefined, "", "#results"],
    ["overview", undefined, "", ""],
    ["trace", undefined, "", "#trace"],
    ["trace", "errors", "&traceFilter=errors", "#trace"],
  ] as const)("goes to %p (filter %p) without what the Trace was on", (tab, filter, left, hash) => {
    const from = { search: "?notification=n&entry=5&action=c1&traceFilter=tools", hash: "#trace" };
    expect(tabAddress(from, tab, filter)).toEqual({ search: `?notification=n${left}`, hash });
  });
});

const CALL: RunPanelPage = { kind: "line", id: "a" };
const LINE: RunPanelPage = { kind: "line", id: "l" };
const FILE: RunPanelPage = { kind: "file", file: { id: "f", name: "a.csv" } };

describe("the panel as a page opens", () => {
  it.each([
    // named, docked, remembered: open
    [false, true, true, true],
    [false, true, false, false],
    [true, true, false, true],
    [false, false, true, false],
    [true, false, false, true],
  ])("tab named %p, docked %p, left open %p: %p", (named, docked, remembered, open) => {
    const at = { entry: "e1", runId: "r1", named, docked, remembered };
    expect(initialRunPanel(at).open).toBe(open);
  });

  it("is on the page of the line it was led to", () => {
    const at = { entry: "e1", runId: "r1", named: true, docked: true, remembered: true };
    expect(shownPage(initialRunPanel(at).pages)).toBeNull();
    expect(shownPage(initialRunPanel({ ...at, line: "l" }).pages)).toEqual(LINE);
  });
});

describe("the panel of a run's page", () => {
  const state = (over: Partial<RunPanelState> = {}): RunPanelState => ({
    ...{ open: true, enlarged: false, entry: "e1", runId: "r1", pages: [], pagesOf: "r1" },
    line: null,
    ...over,
  });
  const after = (from: RunPanelState, ...actions: RunPanelAction[]) => {
    const { open, enlarged, runId, pages, pagesOf } = actions.reduce(runPanelReducer, from);
    return { open, enlarged, runId, page: pagesOf === runId ? shownPage(pages) : null };
  };
  const arrive = (over: object = {}): RunPanelAction => ({
    type: "arrive",
    ...{ entry: "e2", runId: "r2", named: false, docked: true },
    ...over,
  });
  const show = (runId: string): RunPanelAction => ({ type: "show-page", runId, page: CALL });
  const over = { pages: [{ page: LINE }] };

  it.each<[string, RunPanelState, RunPanelAction[], object]>([
    ["a tab drops the pages", state(over), [{ type: "open" }], { page: null }],
    [
      "closing ends the enlarging",
      state({ enlarged: true }),
      [{ type: "close" }],
      { open: false, enlarged: false },
    ],
    ["a page opens it", state({ open: false }), [show("r1")], { open: true, page: CALL }],
    [
      "a page of its own stacks",
      state(over),
      [{ type: "open-page", page: CALL }, { type: "back" }],
      { page: LINE },
    ],
    ["the last back shows the tab", state(over), [{ type: "back" }], { page: null }],
    ["a page of another run waits for it", state(), [show("r2")], { runId: "r1", page: null }],
    ["and is there with it", state(), [show("r2"), arrive()], { runId: "r2", page: CALL }],
    [
      "on a phone too",
      state({ open: false }),
      [show("r2"), arrive({ docked: false })],
      { open: true, page: CALL },
    ],
    ["but not on a third one", state(), [show("r2"), arrive({ runId: "r3" })], { page: null }],
    ["another run drops the pages", state(over), [arrive()], { open: true, page: null }],
    [
      "another run keeps it over the page",
      state({ enlarged: true }),
      [arrive()],
      { enlarged: true },
    ],
    [
      "a way to a line shows its page, over no other",
      state({ pages: [{ page: CALL }, { page: CALL }] }),
      [arrive({ runId: "r1", named: true, line: "l" }), { type: "back" }],
      { page: null },
    ],
    [
      "and until the way back",
      state(),
      [arrive({ runId: "r1", named: true, line: "l" })],
      { page: LINE },
    ],
    ["another run leaves it closed", state({ open: false }), [arrive()], { open: false }],
    [
      "unless its address names a tab",
      state({ open: false }),
      [arrive({ named: true })],
      { open: true },
    ],
    ["another run closes a sheet", state(), [arrive({ docked: false })], { open: false }],
    [
      "unless its address names a tab, there",
      state(),
      [arrive({ docked: false, named: true })],
      { open: true },
    ],
    [
      "the same run keeps a sheet",
      state(),
      [arrive({ runId: "r1", docked: false })],
      { open: true },
    ],
  ])("%s", (_what, from, actions, expected) => {
    expect(after(from, ...actions)).toMatchObject(expected);
  });

  it("turns the page of a line into another's, among the same, and keeps the last one read", () => {
    const among = ["l", "m"];
    const opened = runPanelReducer(state(), { type: "open-page", page: { ...LINE, among } });
    expect(opened.line).toEqual({ id: "l", turned: false });
    const turned = runPanelReducer(opened, { type: "turn-page", id: "m" });
    expect(turned.pages).toEqual([{ page: { kind: "line", id: "m", among } }]);
    const back = runPanelReducer(turned, { type: "back" });
    expect([shownPage(back.pages), back.line]).toEqual([null, { id: "m", turned: true }]);
    // The Trace of another address starts afresh.
    expect(runPanelReducer(back, arrive({ runId: "r1", named: true })).line).toBeNull();
  });

  it("leaves the Trace on the line the Journal opened, another run's once it is there", () => {
    const line = { id: "a", turned: true };
    expect(runPanelReducer(state(), show("r1")).line).toEqual(line);
    const awaited = runPanelReducer(state(), show("r2"));
    expect(runPanelReducer(awaited, arrive()).line).toEqual(line);
    expect(runPanelReducer(awaited, arrive({ runId: "r3" })).line).toBeNull();
    const file = { type: "show-page", runId: "r1", page: FILE } as const;
    expect(runPanelReducer(state(), file).line).toBeNull();
  });

  it("turns no page but a line's", () => {
    for (const from of [state(), state({ pages: [{ page: FILE }] })]) {
      expect(runPanelReducer(from, { type: "turn-page", id: "m" })).toBe(from);
    }
  });
});
