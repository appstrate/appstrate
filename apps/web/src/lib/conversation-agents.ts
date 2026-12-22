// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  totalRunCost,
  worstPricing,
  type CostedRun,
  type RunPricingStatus,
} from "../components/run-cost";
import { isInFlight } from "./run-timeline";

type LaunchedRun = CostedRun & Pick<EnrichedRun, "tool_call_count">;

export interface ConversationAgentsSum {
  /** What they cost with every one below them; null when none is known. */
  cost: number | null;
  pricingStatus: RunPricingStatus | null;
  /** The agents launched and every one below them. */
  agents: number;
  /** The ones not over yet. */
  active: number;
  /** Null once one of them has none recorded, or the list goes on. */
  toolCalls: number | null;
  /** False when the list goes on past `launched`: every figure is then a floor. */
  whole: boolean;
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
  for (const run of launched) {
    const { tool_call_count: own, sub_runs: below } = run;
    agents += 1 + (below?.total ?? 0);
    active += (isInFlight(run) ? 1 : 0) + (below?.active ?? 0);
    const calls = below ? below.tool_call_count : 0;
    toolCalls =
      toolCalls === null || own === null || calls === null ? null : toolCalls + own + calls;
  }
  const spent = launched.map(totalRunCost);
  const costs = spent.flatMap(({ cost }) => cost ?? []);
  return {
    cost: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost) : null,
    pricingStatus: worstPricing(spent.map(({ pricingStatus }) => pricingStatus)),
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
