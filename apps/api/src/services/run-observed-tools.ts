// SPDX-License-Identifier: Apache-2.0

/**
 * What a run observed of an integration's tools, recorded by the platform's tool sources: the
 * remote and platform sources from their own listing, a local one from its sandbox's report.
 */

import type { Tool } from "@appstrate/mcp-transport";
import { getErrorMessage } from "@appstrate/core/errors";
import type { UnavailableToolReason } from "@appstrate/core/sidecar-types";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { logger } from "../lib/logger.ts";
import { latestVersionSince } from "./integration-tool-snapshot-reads.ts";
import { recordToolSnapshot } from "./integration-tool-snapshots.ts";
import { getRunAttribution, recordRunUnavailableTools } from "./state/runs.ts";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";

/**
 * The selected tools the run could not expose, recorded on the run, and the server's listing,
 * which becomes the integration's snapshot only for a platform-origin run (a remote-origin run
 * executes on the caller's machine and is no authority on org state) and never for an integration
 * bound to the runtime. A run no longer in flight records nothing. Never throws: a failure is
 * logged and the run goes on.
 */
export async function recordRunObservedTools(input: {
  run: { id: string; orgId: string; runOrigin: string };
  integrationId: string;
  connectionId: string | null;
  unavailable: readonly { name: string; reason: UnavailableToolReason }[];
  listing?: {
    tools: readonly Tool[];
    truncated: boolean;
    /** Each tool's identity on its server, for a listing that comes sanitised. */
    fingerprints?: ReadonlyMap<string, string>;
    /** The version it is of, a local server's: recorded only while no other is the latest. */
    version?: string;
  };
}): Promise<void> {
  const { run, integrationId, listing } = input;
  try {
    const current = await getRunAttribution(run.orgId, run.id);
    if (!current || !ACTIVE_RUN_STATUSES.has(current.status)) return;
    await recordRunUnavailableTools(
      run.orgId,
      run.id,
      input.unavailable.map((tool) => ({ integrationId, ...tool })),
    );
    if (
      listing === undefined ||
      run.runOrigin !== "platform" ||
      listRuntimeBoundSystemIntegrationIds().includes(integrationId)
    ) {
      return;
    }
    const { version, ...listed } = listing;
    if (version !== undefined && !(await latestVersionSince(integrationId, version))) return;
    await recordToolSnapshot({
      orgId: run.orgId,
      packageId: integrationId,
      connectionId: input.connectionId,
      ...listed,
    });
  } catch (err) {
    logger.warn("tools-observed: not recorded", {
      runId: run.id,
      packageId: integrationId,
      error: getErrorMessage(err),
    });
  }
}
