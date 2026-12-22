// SPDX-License-Identifier: Apache-2.0

import { isCostKnown, totalRunCost, type CostedRun } from "./run-cost";
import { RunCostReadout } from "./run-cost-readout";
import { CellEmpty } from "./table-cells";

/** What a run cost with every run below it; a dash while nothing is known, never a zero. */
export function RunTotalCost({ run }: { run: CostedRun }) {
  const total = totalRunCost(run);
  return isCostKnown(total) ? <RunCostReadout {...total} /> : <CellEmpty />;
}
