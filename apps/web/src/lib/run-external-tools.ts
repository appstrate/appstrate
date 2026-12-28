// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/**
 * The API answers `input: null` for a saved agent's run, given one or not, to a reader without
 * `agents:read`.
 */
export function runInputWithheld(run: EnrichedRun, canReadAgent: boolean): boolean {
  return !run.package_ephemeral && !canReadAgent;
}

/**
 * The run was launched on results of its external tools and nothing else. Never said to who may not
 * read its input: it may have been given one.
 */
export function launchedOnResultsAlone(run: EnrichedRun, canReadAgent: boolean): boolean {
  return run.client_tools !== null && !run.input && !runInputWithheld(run, canReadAgent);
}
