// SPDX-License-Identifier: Apache-2.0

/**
 * Run-status sets derived from `@appstrate/core/run-status`. MUST stay otherwise
 * import-free: the SPA reaches it, and any other import leaks the schema barrel.
 */

import {
  terminalRunStatusValues,
  activeRunStatusValues,
  type RunStatus,
} from "@appstrate/core/run-status";

/**
 * Terminal run statuses — used by event-ingestion ordering, SSE invalidation,
 * and any caller that needs to short-circuit polling.
 */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(terminalRunStatusValues);

/** Mirror of {@link TERMINAL_RUN_STATUSES} for callers gating on "in flight". */
export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(activeRunStatusValues);

/**
 * The runs whose model ended them itself, on what it had to say or on a question to the person: any
 * other terminal status is a failure or a stop.
 */
export const COMPLETED_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "success",
  "input_required",
]);

/**
 * RunEvent types that mark a run as terminal — `run.` and a terminal status, such as
 * `run.success` — the event-stream side of the boundary.
 */
export const TERMINAL_RUN_EVENT_TYPES: ReadonlySet<string> = new Set(
  terminalRunStatusValues.map((status) => `run.${status}`),
);
