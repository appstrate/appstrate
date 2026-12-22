// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { totalRunCost, type CostedRun } from "../components/run-cost";

type LaunchedRun = CostedRun & Pick<EnrichedRun, "tool_call_count">;

export interface ConversationAgentsSum extends ReturnType<typeof totalRunCost> {
  /** The agents launched and every one below them. */
  agents: number;
  /** The ones not over yet. */
  active: number;
  /** Null once one of them has none recorded, or the list goes on. */
  toolCalls: number | null;
  /** False when the list goes on past `launched`: every figure is then a floor. */
  whole: boolean;
}

const NOTHING_SPENT: ReturnType<typeof totalRunCost> = {
  cost: null,
  pricingStatus: null,
  inFlight: false,
};

/** `spent` and what `run` cost with its tree, added by the one rule that adds a run to what is below it. */
function addCost(spent: typeof NOTHING_SPENT, run: LaunchedRun): typeof NOTHING_SPENT {
  const { cost, pricingStatus, inFlight } = totalRunCost(run);
  const sum = totalRunCost({
    status: "success",
    cost: spent.cost,
    cost_pricing_status: spent.pricingStatus,
    sub_runs: {
      total: 1,
      active: 0,
      failed: 0,
      tool_call_count: null,
      cost,
      cost_pricing_status: pricingStatus,
    },
  });
  return { ...sum, inFlight: spent.inFlight || inFlight };
}

/**
 * Everything a conversation's panel counts of its agents, from the rows of the ones it launched
 * (each carries its tree's figures): the one sum the Agents tab, the Tools tab and the Summary say.
 */
export function sumConversationAgents(
  launched: readonly LaunchedRun[],
  { hasMore }: { hasMore: boolean },
): ConversationAgentsSum {
  let agents = 0;
  let active = 0;
  let toolCalls: number | null = hasMore ? null : 0;
  for (const { status, tool_call_count: own, sub_runs: below } of launched) {
    agents += 1 + (below?.total ?? 0);
    active +=
      ((ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(status) ? 1 : 0) + (below?.active ?? 0);
    const calls = below ? below.tool_call_count : 0;
    toolCalls =
      toolCalls === null || own === null || calls === null ? null : toolCalls + own + calls;
  }
  return {
    ...launched.reduce(addCost, NOTHING_SPENT),
    agents,
    active,
    toolCalls,
    whole: !hasMore,
  };
}

/** « 11 agents », or « plus de 134 agents » while the list goes on. */
export function describeAgentsCount(
  { agents, whole }: Pick<ConversationAgentsSum, "agents" | "whole">,
  t: TFunction,
): string {
  return t(whole ? "chat:context.agents.count" : "chat:context.agents.countMore", {
    count: agents,
  });
}

/** The rows under `rootId` (`unfoldedRows`), each with the ids of the agents above it, the root first. */
export function withAbove<T extends { id: string }>(
  rootId: string,
  rows: readonly { run: T; level: number }[],
): { run: T; level: number; above: readonly string[] }[] {
  const path = [rootId];
  return rows.map(({ run, level }) => {
    const above = path.slice(0, level);
    path[level] = run.id;
    return { run, level, above };
  });
}
