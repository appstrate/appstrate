// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/** What the badge of `run` says: its status, but for a question that waits for nobody any more. */
export const shownRunStatus = (run: Pick<EnrichedRun, "answered"> & { status: string }): string =>
  // The run keeps `input_required` for good.
  run.status === "input_required" && run.answered ? "answered" : run.status;
