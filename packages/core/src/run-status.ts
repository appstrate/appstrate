// SPDX-License-Identifier: Apache-2.0

/** Run-status literals, the single source of truth. MUST stay import-free (the SPA imports it). */

export const runStatusValues = [
  "pending",
  "running",
  "success",
  "failed",
  "timeout",
  "cancelled",
] as const;

export type RunStatus = (typeof runStatusValues)[number];

/** Terminal run statuses — runs in any of these states are no longer progressing. */
export const terminalRunStatusValues = ["success", "failed", "timeout", "cancelled"] as const;
export type TerminalRunStatus = (typeof terminalRunStatusValues)[number];

/**
 * The `error` of a run a member cancelled. A run of a tree also ends `cancelled` by the run that
 * launched it, under another text.
 */
export const CANCELLED_BY_USER = "Cancelled by user";

/** Active (non-terminal) run statuses. */
export const activeRunStatusValues = ["pending", "running"] as const;
