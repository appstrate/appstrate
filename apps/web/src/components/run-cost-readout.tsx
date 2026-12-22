// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { COST_UNAVAILABLE, describeRunCost, type RunPricingStatus } from "./run-cost";

interface RunCostReadoutProps {
  /** `runs.cost` — the ledger aggregate. */
  cost: number | null | undefined;
  /** `runs.cost_pricing_status` — what that aggregate is worth. */
  pricingStatus: RunPricingStatus | null | undefined;
  /** Runs the amount covers are not over yet: it is a floor. */
  inFlight?: boolean;
}

/**
 * A run's cost with the caveat its pricing calls for. Every surface that shows a
 * run's cost goes through this, so two of them never disagree about the same run.
 * The tooltip appears only when there is something to explain.
 */
export function RunCostReadout({ cost, pricingStatus, inFlight }: RunCostReadoutProps) {
  const { t } = useTranslation("agents");
  const { text, tooltipKey } = describeRunCost(cost, pricingStatus, inFlight);

  if (!tooltipKey) return <span>{text}</span>;

  return (
    <Tooltip>
      {/* Focusable trigger: the readout is otherwise plain text, so keyboard
            users would have no way to reach the explanation — which is the only
            place the caveat is stated. */}
      <TooltipTrigger
        render={<span tabIndex={0} className="cursor-default underline decoration-dotted" />}
      >
        {text}
        {/* Visible marker so the caveat survives without hover/focus — a
                tooltip alone would let a floor figure read as exact. The
                placeholder is already its own signal and takes no marker. */}
        {text !== COST_UNAVAILABLE && <span aria-hidden>*</span>}
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <span className="block text-xs">{t(tooltipKey)}</span>
      </TooltipContent>
    </Tooltip>
  );
}
