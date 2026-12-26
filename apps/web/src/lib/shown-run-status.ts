// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isTalkedTo } from "./exchange-message";

/**
 * What the badge of `run` says: its status, but for a question that waits for nobody any more, and
 * for a turn that went well with an agent made to be talked to, which says nothing (`null`).
 */
export function shownRunStatus(
  run: Pick<EnrichedRun, "answered" | "message_field" | "of_assistant"> & { status: string },
): string | null {
  // The run keeps `input_required` for good.
  if (run.status === "input_required" && run.answered) return "answered";
  return run.status === "success" && isTalkedTo(run) ? null : run.status;
}
