// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";

/**
 * Whether `run` is read as a message: its agent is made to be talked to. The runs an assistant makes
 * without its owner hold what it was asked, and are read as any other.
 */
export const isTalkedTo = (run: Pick<EnrichedRun, "message_field" | "of_assistant">): boolean =>
  run.message_field !== null && !run.of_assistant;

/** Whether a message may follow `run`: it ended, and not on a question. */
export const isAtRest = (run: Pick<EnrichedRun, "status">): boolean =>
  isTerminalRunStatus(run.status) && run.status !== "input_required";
