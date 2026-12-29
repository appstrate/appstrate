// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { shownPage } from "../../components/side-panel/stacked-page.ts";
import {
  initialRunPanel,
  lineRead,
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
    const from = { search: "?notification=n&entry=5%3A0&traceFilter=tools", hash: "#trace" };
    expect(tabAddress(from, tab, filter)).toEqual({ search: `?notification=n${left}`, hash });
  });
});

const CALL: RunPanelPage = { kind: "line", id: "a" };
const LINE: RunPanelPage = { kind: "line", id: "l" };
const FILE: RunPanelPage = { kind: "file", file: { id: "f", name: "f.md" } };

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
    ...{ leftPage: null, awaited: false },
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
  /** Pressed in the Journal, it leads to another address, of another run or tab. */
  const show = (runId: string, moves = true): RunPanelAction => ({
    ...{ type: "show-page", runId, page: CALL, moves },
  });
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
      "a file stacks over a line",
      state(over),
      [
        { type: "open-page", page: FILE },
        { type: "back", left: 1 },
      ],
      { page: LINE },
    ],
    [
      "a line takes the place of the one shown",
      state(over),
      [{ type: "open-page", page: CALL }],
      { page: CALL },
    ],
    [
      "and keeps its way back",
      state(over),
      [
        { type: "open-page", page: CALL },
        { type: "back", left: 0 },
      ],
      { page: null },
    ],
    [
      "a line pressed in the Journal is there once its address is the Trace's",
      state(),
      [show("r1"), arrive({ runId: "r1", named: true })],
      { runId: "r1", page: CALL },
    ],
    [
      "and goes with the address after that",
      state(),
      [show("r1"), arrive({ runId: "r1", named: true }), arrive({ runId: "r1", entry: "e3" })],
      { page: null },
    ],
    [
      "one that leads to no address does not outlive the next",
      state(),
      [show("r1", false), arrive({ runId: "r1" })],
      { page: null },
    ],
    ["the last back shows the tab", state(over), [{ type: "back", left: 0 }], { page: null }],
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
      [arrive({ runId: "r1", named: true, line: "l" }), { type: "back", left: 0 }],
      { page: null },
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

  const back: RunPanelAction = { type: "back", left: 0 };
  it.each<[string, RunPanelAction[], string | null]>([
    ["marks the line shown", [], "l"],
    ["then the one gone back from", [back], "l"],
    ["the one it turned to", [{ type: "open-page", page: CALL }, back], "a"],
    // A Trace that marks another line since would take the older one for a new opening.
    ["none once another page opens", [back, { type: "open-page", page: FILE }], null],
    ["none once a tab is chosen", [back, { type: "open" }], null],
    ["none once the Journal shows a page", [back, show("r2"), arrive({ runId: "r1" })], null],
    ["none at another address", [back, arrive({ runId: "r1" })], null],
  ])("%s", (_what, actions, line) => {
    expect(lineRead(actions.reduce(runPanelReducer, state(over)), "r1")).toBe(line);
  });

  it("marks a line in the Trace of its own run alone", () => {
    const left = [show("r2"), arrive(), back].reduce(runPanelReducer, state());
    expect([lineRead(left, "r2"), lineRead(left, "r1")]).toEqual(["a", null]);
  });
});
