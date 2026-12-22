// SPDX-License-Identifier: Apache-2.0

import { logger } from "../lib/logger.ts";
import { abortRun } from "./run-tracker.ts";
import { stopWorkloadAndWait } from "./stop-workload.ts";
import { synthesiseFinalize } from "./run-event-ingestion.ts";

/**
 * End a run from outside its loop: abort the loop (on this instance or the one hosting it), stop
 * its workload and wait for the stop (bounded) before its terminal is written, so nothing of it
 * still runs with live credentials once it reads as ended, and an output emitted meanwhile is kept.
 * On a wedged workload the terminal is forced.
 *
 * Resolves `true` when this call closed the run, `false` when its own terminal won the close.
 */
export async function stopAndFinalize(
  runId: string,
  status: "cancelled" | "failed",
  message: string,
): Promise<boolean> {
  abortRun(runId);
  if (!(await stopWorkloadAndWait(runId))) {
    logger.warn("run stop: workload stop unacknowledged, force-finalizing", { runId, status });
  }
  return synthesiseFinalize(runId, { status, error: { message } });
}

export function cancelRun(runId: string, message: string): Promise<boolean> {
  return stopAndFinalize(runId, "cancelled", message);
}
