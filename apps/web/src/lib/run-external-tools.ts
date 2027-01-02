// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/**
 * The reader may not be shown the whole input: without `agents:read`, the API serves of a saved
 * agent's run what they gave it themselves, or `null`, never saying whether there is more.
 */
export function runInputWithheld(run: EnrichedRun, canReadAgent: boolean): boolean {
  return !run.package_ephemeral && !canReadAgent;
}

/**
 * The run was launched on results of its external tools and nothing else. Never said to who may not
 * read all of its input: it may have been given one.
 */
export function launchedOnResultsAlone(run: EnrichedRun, canReadAgent: boolean): boolean {
  if (run.client_tools === null || run.input || run.message) return false;
  return !runInputWithheld(run, canReadAgent);
}
