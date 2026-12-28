// SPDX-License-Identifier: Apache-2.0

/**
 * What a run cost, alone or with the runs below it, and the caveat its figure needs.
 *
 * `cost = 0` is not a fact until the ledger says the
 * model HAD rates. `unpriced` means the platform could not price the run at
 * all, so the amount is withheld rather than rounded down to a confident zero;
 * `partial` means part of the consumption was priced at zero for lack of a
 * rate, so the amount shown is a floor and says so.
 */

import type { EnrichedRun, RunWireDto, SubRunsSummary } from "@appstrate/shared-types";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import i18n from "../i18n";
import type { ConversationLine } from "../lib/run-conversation";
import { isInFlight } from "../lib/run-timeline";

/**
 * Pricing provenance as carried by the run DTO / the `run_metric` SSE frame.
 * Derived from the wire contract rather than restated — the vocabulary is owned
 * by `@appstrate/db/pricing-status` and reaches here through `RunWireDto`.
 */
export type RunPricingStatus = NonNullable<RunWireDto["cost_pricing_status"]>;

/** i18n key of the caveat a figure needs, or `null` when it stands on its own. */
type CostTooltipKey =
  | "run.costUnpricedTooltip"
  | "run.costUnpricedFloorTooltip"
  | "run.costPartialTooltip"
  | "run.costInFlightTooltip";

interface RunCostDisplay {
  /** The value to render — a formatted amount, or the em-dash placeholder. */
  text: string;
  /**
   * i18n key of the explanation the reader needs, or `null` when the figure
   * stands on its own. Flat dotted key — passed verbatim to `t()`.
   *
   * Doubles as the "is this figure qualified?" flag: every key here means the
   * amount is a floor, and the placeholder key is the only one that is not an
   * amount. A separate boolean would restate what this field already decides.
   */
  tooltipKey: CostTooltipKey | null;
}

/** Rendered instead of an amount when nothing could be priced. */
export const COST_UNAVAILABLE = "—";

/**
 * Decide what to show for a run's cost.
 *
 * `null` / absent `pricingStatus` is deliberately treated as `priced`: it means
 * "recorded before this was tracked", and downgrading every historical run to a
 * warning would cry wolf on the entire back catalogue. The reverse mistake —
 * reading `null` as a positive priced claim in an ACCOUNTING context — is what
 * the ledger consumers are warned about; here the stake is one dashboard label.
 */
export function describeRunCost(
  cost: number | null | undefined,
  pricingStatus: RunPricingStatus | null | undefined,
  inFlight = false,
): RunCostDisplay {
  const amount = cost ?? 0;
  // The placeholder is for having NOTHING to say, not for the status alone.
  // `computeRunSpend` aggregates worst-of, so ONE unpriced row makes a whole
  // run `unpriced` — and a run can mix a correctly-priced $12.50 of proxy
  // calls with a single call nobody could price. Withholding the figure there
  // would throw away a number the platform genuinely knows, to avoid
  // overstating one it does not. Show it, and mark it a floor.
  if (pricingStatus === "unpriced" && amount === 0) {
    return { text: COST_UNAVAILABLE, tooltipKey: "run.costUnpricedTooltip" };
  }
  // Four decimals: a single cheap call rounds to $0.00 at two, and the readout
  // is the only place a per-run spend is visible. Written the interface's way:
  // « 0,0017 $ » in French.
  const text = new Intl.NumberFormat(i18n.language, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  }).format(amount);
  if (pricingStatus === "unpriced") return { text, tooltipKey: "run.costUnpricedFloorTooltip" };
  if (pricingStatus === "partial") return { text, tooltipKey: "run.costPartialTooltip" };
  if (inFlight) return { text, tooltipKey: "run.costInFlightTooltip" };
  return { text, tooltipKey: null };
}

export type CostedRun = Pick<EnrichedRun, "status" | "cost" | "cost_pricing_status" | "sub_runs">;

/** Worst first, as the ledger aggregates them. */
const WORST_PRICING = ["unpriced", "partial", "priced"] as const satisfies RunPricingStatus[];

const worstPricing = (statuses: readonly (RunPricingStatus | null | undefined)[]) =>
  WORST_PRICING.find((status) => statuses.includes(status)) ?? null;

/**
 * The runs of a tree added up, by the rules of a row's own `sub_runs`, which is read with the row
 * and does not follow them: `totalRunCost` and the pill then read the same whichever says it.
 */
export function summarizeSubRuns(
  runs: readonly Pick<EnrichedRun, "status" | "cost" | "cost_pricing_status" | "tool_call_count">[],
): SubRunsSummary | null {
  if (runs.length === 0) return null;
  const costs = runs.flatMap(({ cost }) => cost ?? []);
  const toolCalls = runs.map((run) => run.tool_call_count);
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
  return {
    total: runs.length,
    active: runs.filter(isInFlight).length,
    failed: runs.filter(({ status }) => isFailedRunStatus(status)).length,
    cost: costs.length > 0 ? sum(costs) : null,
    cost_pricing_status: worstPricing(runs.map((run) => run.cost_pricing_status)),
    tool_call_count: toolCalls.every((count) => count != null) ? sum(toolCalls) : null,
  };
}

/** What was spent, by a run, several, or a conversation. `cost` is null when it is not known. */
export interface Spend {
  cost: number | null;
  pricingStatus: RunPricingStatus | null;
  /** A run it covers is not over: the amount is only a floor. */
  inFlight: boolean;
}

/** Something is known of a total: an amount, or that no model it used has a rate. */
export const isCostKnown = ({ cost, pricingStatus }: Pick<Spend, "cost" | "pricingStatus">) =>
  cost !== null || pricingStatus === "unpriced";

/** Several spends as one, priced as the worst of them. Its cost is null when none is known. */
export function totalSpend(spends: readonly Spend[]): Spend {
  const costs = spends.flatMap(({ cost }) => cost ?? []);
  return {
    cost: costs.length > 0 ? costs.reduce((total, cost) => total + cost, 0) : null,
    pricingStatus: worstPricing(spends.map(({ pricingStatus }) => pricingStatus)),
    inFlight: spends.some(({ inFlight }) => inFlight),
  };
}

/** What the runs of a summary spent. */
export const summarySpend = ({
  cost,
  cost_pricing_status,
  active,
}: Pick<SubRunsSummary, "cost" | "cost_pricing_status" | "active">): Spend => ({
  cost,
  pricingStatus: cost_pricing_status,
  inFlight: active > 0,
});

/**
 * What a listed line cost: the whole conversation it stands for, sub-runs included, else its run
 * (`totalRunCost`). A run's own page says the run's, though the run it reads names the conversation.
 */
export function lineCost(run: CostedRun & ConversationLine): Spend {
  const shown = totalRunCost(run);
  if (!run.conversation) return shown;
  const whole = summarySpend(run.conversation);
  return { ...whole, inFlight: whole.inFlight || shown.inFlight };
}

/** A run's own cost plus its sub-runs'. */
export function totalRunCost(run: CostedRun): Spend {
  const own = {
    cost: run.cost ?? null,
    pricingStatus: run.cost_pricing_status ?? null,
    inFlight: isInFlight(run),
  };
  return run.sub_runs ? totalSpend([own, summarySpend(run.sub_runs)]) : own;
}
