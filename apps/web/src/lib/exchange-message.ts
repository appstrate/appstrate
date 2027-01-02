// SPDX-License-Identifier: Apache-2.0

import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";

/**
 * Whether a message goes on with `run`, as a guess until the API says it (`can_message`): its agent
 * takes one, or, for one no list already read names, it was given one itself. The runs an assistant
 * makes without its owner hold what it was asked, and are read as any other.
 */
export const isTalkedTo = (
  run: Pick<EnrichedRun, "of_assistant"> & Partial<Pick<EnrichedRun, "message">>,
  agent: Pick<AgentListItem, "message"> | undefined,
): boolean => !run.of_assistant && !!(agent ?? run).message;

/** Whether a message may follow `run`: it ended, and not on a question. */
export const isAtRest = (run: Pick<EnrichedRun, "status">): boolean =>
  isTerminalRunStatus(run.status) && run.status !== "input_required";
