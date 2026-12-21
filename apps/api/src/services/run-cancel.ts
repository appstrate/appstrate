// SPDX-License-Identifier: Apache-2.0

import { logger } from "../lib/logger.ts";
import { abortRun } from "./run-tracker.ts";
import { stopWorkloadAndWait } from "./stop-workload.ts";
import { synthesiseFinalize } from "./run-event-ingestion.ts";

/**
 * Cancel a run: abort its loop (on this instance or the one hosting it), stop its workload and
 * wait for the stop (bounded) before its `cancelled` terminal is written, so nothing of it still
 * runs with live credentials once it reads as ended. On a wedged workload the terminal is forced.
 *
 * Resolves `true` when this call closed the run, `false` when its own terminal won the close.
 */
export async function cancelRun(runId: string, message: string): Promise<boolean> {
  abortRun(runId);
  if (!(await stopWorkloadAndWait(runId))) {
    logger.warn("run cancel: workload stop unacknowledged, force-finalizing", { runId });
  }
  return synthesiseFinalize(runId, { status: "cancelled", error: { message } });
}
