// SPDX-License-Identifier: Apache-2.0

/** What the chat adds to a platform tool's result, and to the budget its notes state. */

import type { LoopBudget, PlatformToolResult } from "@appstrate/runner-pi/platform-result";
import type {
  LINKED_SUMMARY_FIELD,
  LinkedResultSummary,
} from "@appstrate/ui/transcript/tool-result";
import type { ChatTurnRef } from "../launch-origin.ts";

/** A platform tool's result, with what the chat's screen and transcript keep of it. */
export interface PiToolResult extends PlatformToolResult {
  /** Platform-owned metadata for the UI. Remote result text never supplies destinations. */
  actedSpaceIds?: readonly string[];
  /** The run the call returned ended, whose end its stored response tells; never stored itself. */
  endedRunId?: string;
  /** The agent's answer the user reads as it is: its stored response says `shownToUser` instead. */
  shownAnswer?: string;
  /** Asks the loop to end the turn, which it does when every result of the message asks. Never stored. */
  terminate?: true;
  /**
   * What the UI reads of the outcome of a result whose text the turn kept behind a link, read
   * before the link: its status and failure. Persisted with the output; never the model's.
   */
  [LINKED_SUMMARY_FIELD]?: LinkedResultSummary;
}

/** The hosting turn's budget: what each tool result states, and what bounds the run tools. */
export interface PiTurnBudget extends LoopBudget {
  /**
   * Trace attribution, and the origin of every run this turn launches, so an orphaned run can
   * still report back (C3) and the turn's transcript learns each run its calls launch.
   */
  turn: ChatTurnRef;
}
