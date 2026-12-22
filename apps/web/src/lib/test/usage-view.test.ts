// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  callFilters,
  changeUsageView,
  isNarrowed,
  NO_FILTER,
  readUsageView,
  usageHref,
  type UsageView,
} from "../usage-view.ts";

const NOW = Date.parse("2026-12-21T15:00:00Z");
const SPACES = ["spc_a", "spc_b"];
const SUMMARY: UsageView = { view: "summary", period: "30d", ...NO_FILTER };
const CALLS: UsageView = { ...SUMMARY, view: "calls" };
const FULL: UsageView = {
  view: "calls",
  period: "90d",
  day: "2026-12-09",
  tool: "list/deals & more",
  caller: "@acme/triage",
  spaces: ["spc_b", "spc_a"],
  failed: true,
};

const read = (search: string) => readUsageView(new URLSearchParams(search), SPACES, NOW, "UTC");
const href = (view: UsageView, search = "") => usageHref(new URLSearchParams(search), view);
const reread = (view: UsageView) => read(href(view).split("#")[0]!);

describe("the address of the usage", () => {
  it("reads back what it writes, on the tab", () => {
    for (const view of [SUMMARY, CALLS, FULL, { ...CALLS, caller: "chat" }]) {
      expect(reread(view)).toEqual(view);
      expect(href(view)).toEndWith("#usage");
    }
    expect(href(SUMMARY)).toBe("#usage");
  });

  it("keeps the other panels' parameters, and drops the filters on the way back to the summary", () => {
    const search = href(FULL, "toolStatus=new").split("#")[0]!;
    expect(search).toContain("toolStatus=new");
    expect(href({ ...FULL, view: "summary" }, search)).toBe("?toolStatus=new&period=90d#usage");
  });

  it("leaves the open call behind", () => {
    expect(href(FULL, "call=7")).toBe(href(FULL));
    expect(href(SUMMARY, "call=7")).toBe("#usage");
  });

  it("reads a value the page cannot show as absent", () => {
    const wrong = [
      "period=1y",
      "day=2026-02-31",
      "day=hier",
      // Before the period, and after today.
      "day=2026-11-01",
      "day=2026-12-22",
      "tool=",
      `tool=${"x".repeat(129)}`,
      "tool=a%00b",
      "caller=robot",
      "space=spc_c,nope",
      "failed=false",
    ];
    for (const search of wrong)
      expect([search, read(`view=calls&${search}`)]).toEqual([search, CALLS]);
    expect(read("view=other&failed=true")).toEqual(SUMMARY);
    expect(read("view=calls&space=spc_c,spc_b").spaces).toEqual(["spc_b"]);
  });

  it("changes the period under the filters, all but a day it no longer holds", () => {
    const change = (patch: Partial<UsageView>) => changeUsageView(FULL, patch, SPACES, NOW, "UTC");
    expect(change({ period: "30d" })).toEqual({ ...FULL, period: "30d" });
    expect(change({ period: "7d" })).toEqual({ ...FULL, period: "7d", day: undefined });
  });
});

it("narrows to no space the page does not offer", () => {
  const patch = { spaces: ["spc_c", "spc_b"] };
  expect(changeUsageView(CALLS, patch, SPACES, NOW, "UTC").spaces).toEqual(["spc_b"]);
  expect(changeUsageView(CALLS, patch, [], NOW, "UTC").spaces).toEqual([]);
});

it("is narrowed by any filter, a day alone included, not by its period", () => {
  expect(isNarrowed({ ...CALLS, period: "7d" })).toBe(false);
  expect(isNarrowed({ ...CALLS, day: "2026-12-09" })).toBe(true);
  expect(isNarrowed({ ...CALLS, failed: true })).toBe(true);
});

describe("callFilters", () => {
  it("asks for an agent by its id, for any other caller by its origin", () => {
    expect(callFilters(FULL)).toEqual({
      tool_name: "list/deals & more",
      agent_package_id: "@acme/triage",
      failed: "true",
      spaceId: ["spc_b", "spc_a"],
    });
    expect(callFilters({ ...CALLS, caller: "inline_run" })).toEqual({ origin: "inline_run" });
  });

  it("is empty for a day alone, which narrows the period instead", () => {
    expect(callFilters({ ...CALLS, day: "2026-12-09" })).toEqual({});
  });
});
