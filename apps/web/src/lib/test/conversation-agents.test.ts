// SPDX-License-Identifier: Apache-2.0

/** What a conversation says of all its agents, summed from the rows of the ones it launched. */

import { describe, expect, it } from "bun:test";
import { makeRun, makeSubRuns } from "../../test/run-fixture.ts";
import { sumConversationAgents } from "../conversation-agents.ts";

const agent = (over: Parameters<typeof makeRun>[0] = {}) =>
  makeRun({ tool_call_count: 0, cost: null, cost_pricing_status: null, sub_runs: null, ...over });

const whole = { hasMore: false };

describe("sumConversationAgents", () => {
  it("counts the agents launched and every one below them, their costs and calls added", () => {
    const sum = sumConversationAgents(
      [
        agent({
          cost: 0.1,
          cost_pricing_status: "priced",
          tool_call_count: 4,
          sub_runs: makeSubRuns({
            total: 9,
            cost: 0.35,
            cost_pricing_status: "priced",
            tool_call_count: 57,
          }),
        }),
        agent({ cost: 0.05, cost_pricing_status: "priced", tool_call_count: 3 }),
      ],
      whole,
    );
    expect(sum).toMatchObject({
      agents: 11,
      active: 0,
      toolCalls: 64,
      pricingStatus: "priced",
      whole: true,
    });
    expect(sum.cost).toBeCloseTo(0.5);
  });

  it("adds what is known beside a null cost, and knows none when every cost is null", () => {
    expect(sumConversationAgents([agent({ cost: 0.2 }), agent()], whole).cost).toBeCloseTo(0.2);
    expect(
      sumConversationAgents([agent(), agent({ sub_runs: makeSubRuns() })], whole).cost,
    ).toBeNull();
  });

  it("is priced as the worst of them, whichever agent carries it", () => {
    const priced = agent({ cost: 1, cost_pricing_status: "priced" });
    const partialBelow = agent({
      sub_runs: makeSubRuns({ cost: 1, cost_pricing_status: "partial" }),
    });
    expect(sumConversationAgents([priced, partialBelow], whole).pricingStatus).toBe("partial");
    expect(sumConversationAgents([partialBelow, priced], whole).pricingStatus).toBe("partial");
  });

  it("counts the ones still going at every depth", () => {
    const sum = sumConversationAgents(
      [
        agent({ status: "running" }),
        agent({ sub_runs: makeSubRuns({ total: 3, active: 2 }) }),
        agent({ cost: 0.1 }),
      ],
      whole,
    );
    expect(sum).toMatchObject({ agents: 6, active: 3 });
  });

  it("knows no number of calls once one agent has none recorded, itself or below", () => {
    const counted = agent({ tool_call_count: 4 });
    expect(
      sumConversationAgents([counted, agent({ tool_call_count: null })], whole).toolCalls,
    ).toBeNull();
    expect(
      sumConversationAgents(
        [counted, agent({ sub_runs: makeSubRuns({ tool_call_count: null }) })],
        whole,
      ).toolCalls,
    ).toBeNull();
  });

  it("claims neither the whole nor a number of calls when the list goes on", () => {
    expect(sumConversationAgents([agent({ tool_call_count: 4 })], { hasMore: true })).toMatchObject(
      { agents: 1, whole: false, toolCalls: null },
    );
  });
});
