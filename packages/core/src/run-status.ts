// SPDX-License-Identifier: Apache-2.0

/** Run-status literals, the single source of truth. MUST stay import-free (the SPA imports it). */

export const runStatusValues = [
  "pending",
  "running",
  "success",
  "input_required",
  "failed",
  "timeout",
  "cancelled",
] as const;

export type RunStatus = (typeof runStatusValues)[number];

/** Terminal run statuses — runs in any of these states are no longer progressing. */
export const terminalRunStatusValues = [
  "success",
  "input_required",
  "failed",
  "timeout",
  "cancelled",
] as const;
export type TerminalRunStatus = (typeof terminalRunStatusValues)[number];

/**
 * The terminal statuses a runner outside the platform may report. `input_required` is not one: the
 * platform asks the person through its own loop, and believes no other that says it did.
 */
export const reportedRunStatusValues = ["success", "failed", "timeout", "cancelled"] as const;
export type ReportedRunStatus = (typeof reportedRunStatusValues)[number];

/**
 * The `error` of a run a member cancelled. A run of a tree also ends `cancelled` by the run that
 * launched it, under another text.
 */
export const CANCELLED_BY_USER = "Cancelled by user";

/** The `error` of a run that asked a question nobody will answer: it ended, `cancelled`, unanswered. */
export const QUESTION_ABANDONED = "Its question was abandoned";

/** The `error` of a run that ended on a question its transcript does not hold: it ended `failed`. */
export const QUESTION_LOST =
  "The run ended on a question that could not be recorded, so nobody can answer it.";

/** Active (non-terminal) run statuses. */
export const activeRunStatusValues = ["pending", "running"] as const;
