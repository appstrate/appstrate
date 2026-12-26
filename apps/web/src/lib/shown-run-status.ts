// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/**
 * What the badge of `run` says: its status, but for a question that waits for nobody any more, and
 * for a turn of a conversation that went well, which says nothing (`null`).
 */
export function shownRunStatus(
  run: Pick<EnrichedRun, "answered_by_run_id" | "interaction_mode"> & { status: string },
): string | null {
  // The run keeps `input_required` for good.
  if (run.status === "input_required" && run.answered_by_run_id !== null) return "answered";
  return run.status === "success" && run.interaction_mode === "conversation" ? null : run.status;
}
