// SPDX-License-Identifier: Apache-2.0

/** What a run cost with the runs below it: the sum, its caveat, and the dash when nothing is known. */

import { describe, expect, it } from "bun:test";
import type { SubRunsSummary } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import {
  COST_UNAVAILABLE,
  describeRunCost,
  summarizeSubRuns,
  totalRunCost,
  type CostedRun,
} from "../run-cost.ts";
import { RunTotalCost } from "../run-total-cost.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const below = (over: Partial<SubRunsSummary> = {}): SubRunsSummary => ({
  total: 2,
  active: 0,
  failed: 0,
  cost: 0.25,
  cost_pricing_status: "priced",
  tool_call_count: 3,
  ...over,
});
const run = (over: Partial<CostedRun> = {}): CostedRun => ({
  status: "success",
  cost: 0.5,
  cost_pricing_status: "priced",
  sub_runs: null,
  ...over,
});

describe("totalRunCost", () => {
  it("adds what the sub-runs cost", () => {
    expect(totalRunCost(run({ sub_runs: below() }))).toEqual({
      cost: 0.75,
      pricingStatus: "priced",
      inFlight: false,
    });
  });

  it("counts the side that is known, and knows nothing when neither is", () => {
    const cost = (over: Partial<CostedRun>) => totalRunCost(run(over)).cost;
    expect(cost({ cost: null, sub_runs: below() })).toBe(0.25);
    expect(cost({ sub_runs: below({ cost: null }) })).toBe(0.5);
    expect(cost({ cost: null, sub_runs: below({ cost: null }) })).toBeNull();
    expect(cost({ cost: null })).toBeNull();
    expect(cost({ cost: 0 })).toBe(0);
  });

  it("is priced as the worst of the two", () => {
    const status = (own: CostedRun["cost_pricing_status"], sub: typeof own) =>
      totalRunCost(run({ cost_pricing_status: own, sub_runs: below({ cost_pricing_status: sub }) }))
        .pricingStatus;
    expect(status("priced", "partial")).toBe("partial");
    expect(status("partial", "unpriced")).toBe("unpriced");
    expect(status("unpriced", "priced")).toBe("unpriced");
    expect(status(null, "priced")).toBe("priced");
    expect(status(null, null)).toBeNull();
  });

  it("is in flight while the run or one below it goes", () => {
    const inFlight = (over: Partial<CostedRun>) => totalRunCost(run(over)).inFlight;
    expect(inFlight({ status: "running" })).toBe(true);
    expect(inFlight({ status: "pending" })).toBe(true);
    expect(inFlight({ sub_runs: below({ active: 1 }) })).toBe(true);
    expect(inFlight({ status: "failed", sub_runs: below() })).toBe(false);
  });

  it("reads a row that carries no sub-run field", () => {
    const { sub_runs: _absent, ...bare } = run();
    expect(totalRunCost(bare as CostedRun).cost).toBe(0.5);
  });
});

describe("summarizeSubRuns", () => {
  type Row = Parameters<typeof summarizeSubRuns>[0][number];
  const row = (over: Partial<Row> = {}): Row => ({
    status: "success",
    cost: 0.25,
    cost_pricing_status: "priced",
    tool_call_count: 3,
    ...over,
  });

  it("adds up the runs of a tree as the server does", () => {
    expect(
      summarizeSubRuns([
        row(),
        row({ status: "failed", cost: 0.5, tool_call_count: 1 }),
        row({ status: "timeout", cost: null }),
        row({ status: "running", cost: 1 }),
        row({ status: "pending", cost: null, cost_pricing_status: null }),
      ]),
    ).toEqual({
      total: 5,
      active: 2,
      failed: 2,
      cost: 1.75,
      cost_pricing_status: "priced",
      tool_call_count: 13,
    });
  });

  it("knows no cost when no run has one, a zero being one", () => {
    expect(summarizeSubRuns([row({ cost: null })])?.cost).toBeNull();
    expect(summarizeSubRuns([row({ cost: null }), row({ cost: 0 })])?.cost).toBe(0);
  });

  it("is priced as the worst of them, and counts no tool calls once one run has none recorded", () => {
    const worst = summarizeSubRuns([
      row({ cost_pricing_status: "partial" }),
      row({ cost_pricing_status: "unpriced", tool_call_count: null }),
      row(),
    ]);
    expect(worst).toMatchObject({ cost_pricing_status: "unpriced", tool_call_count: null });
  });

  it("is nothing without a run", () => {
    expect(summarizeSubRuns([])).toBeNull();
  });

  it("makes a total with the run's own live cost, whatever its row said of its sub-runs", () => {
    const live = run({ status: "running", cost: 0.1, sub_runs: below({ total: 1, cost: 9 }) });
    expect(totalRunCost({ ...live, sub_runs: summarizeSubRuns([row(), row()]) })).toEqual({
      cost: 0.6,
      pricingStatus: "priced",
      inFlight: true,
    });
  });
});

describe("RunTotalCost", () => {
  const text = (over: Partial<CostedRun>) =>
    render(<RunTotalCost run={run(over)} />).replace(/<[^>]*>/g, "");

  it("draws a dash, never a zero, while nothing is known", () => {
    for (const status of ["success", "running"] as const) {
      expect(text({ status, cost: null, cost_pricing_status: null })).toBe("—");
    }
  });

  it("draws the unpriced placeholder and the floor mark of every other cost", () => {
    expect(text({ cost: null, cost_pricing_status: "unpriced" })).toBe(COST_UNAVAILABLE);
    expect(text({ cost_pricing_status: "partial" })).toBe("0,5000\u00a0$*");
    expect(text({ sub_runs: below() })).toBe("0,7500\u00a0$");
  });

  it("marks the amount as a floor while a run it covers goes, the pricing caveat first", () => {
    expect(text({ sub_runs: below({ active: 1 }) })).toBe("0,7500\u00a0$*");
    expect(describeRunCost(0.5, "priced", true).tooltipKey).toBe("run.costInFlightTooltip");
    expect(describeRunCost(0.5, "partial", true).tooltipKey).toBe("run.costPartialTooltip");
  });
});
