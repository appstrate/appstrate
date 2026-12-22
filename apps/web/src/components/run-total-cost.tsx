// SPDX-License-Identifier: Apache-2.0

import { totalRunCost, type CostedRun } from "./run-cost";
import { RunCostReadout } from "./run-cost-readout";
import { CellEmpty } from "./table-cells";

/** What a run cost with every run below it; a dash while nothing is known, never a zero. */
export function RunTotalCost({ run }: { run: CostedRun }) {
  const { cost, pricingStatus, inFlight } = totalRunCost(run);
  if (cost === null && pricingStatus !== "unpriced") return <CellEmpty />;
  return <RunCostReadout cost={cost} pricingStatus={pricingStatus} inFlight={inFlight} />;
}
