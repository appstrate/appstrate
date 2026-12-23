// SPDX-License-Identifier: Apache-2.0

import { isCostKnown, totalRunCost, type CostedRun, type Spend } from "./run-cost";
import { RunCostReadout } from "./run-cost-readout";
import { CellEmpty } from "./table-cells";

/** What was spent; a dash while nothing is known, never a zero. */
export function SpendReadout({ spend }: { spend: Spend }) {
  return isCostKnown(spend) ? <RunCostReadout {...spend} /> : <CellEmpty />;
}

/** What a run cost with every run below it. */
export function RunTotalCost({ run }: { run: CostedRun }) {
  return <SpendReadout spend={totalRunCost(run)} />;
}
