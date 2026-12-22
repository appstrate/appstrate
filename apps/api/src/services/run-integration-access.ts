// SPDX-License-Identifier: Apache-2.0

/**
 * What a platform run may reach of an integration: the integration must be declared by the
 * definition the run executes and active in its space, and a connection must be one the run
 * bound. The run's sidecar routes (`routes/internal.ts`) and the in-process run loop's tool
 * sources ask the same questions here.
 */

import { z } from "zod";
import type { ResolvedConnection, ResolvedConnectionMap } from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { readApiAccess, type ApiAccess } from "@appstrate/core/api-access";
import { ApiError, conflict, invalidRequest, notFound } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import { requireRunBoundMember } from "../lib/run-bound-connection.ts";
import { isIntegrationActive } from "./integration-connections.ts";
import {
  getRunEffectiveAgent,
  runAgentGoneDetail,
  runPinnedVersionGoneDetail,
  type RunAgentGone,
  type RunPinnedVersionGone,
} from "./run-effective-agent.ts";

/** The run columns the access rule reads. */
export interface RunIntegrationAccessRun {
  packageId: string;
  orgId: string;
  spaceId: string;
  versionRef: string | null;
}

/**
 * The definition the run EXECUTES (`getRunEffectiveAgent`: the pinned version's snapshot, else
 * the draft) must declare `integrationId`, and the integration must be active in the run's
 * space. Reading the mutable draft of a pinned run would let a post-kickoff edit change what a
 * leaked run token reaches, in both directions.
 */
export async function assertRunDeclaresIntegration(
  integrationId: string,
  run: RunIntegrationAccessRun,
  runId: string,
): Promise<void> {
  const effective = await getRunEffectiveAgent(run);
  if (effective.status !== "ok") throw runDefinitionGone(effective, runId);
  const integrations = asRecord(asRecord(asRecord(effective.manifest).dependencies).integrations);
  if (!(integrationId in integrations)) {
    logger.warn("Integration request rejected — not declared by agent", {
      runId,
      packageId: integrationId,
      agentId: effective.id,
    });
    throw notFound(`Integration '${integrationId}' is not a dependency of the running agent`);
  }
  // The spawn resolver's activation rule: an enabled row, or with no row the deployment's
  // default or an offer that reaches the space. A disabled row stays inactive.
  if (!(await isIntegrationActive(integrationId, run.spaceId))) {
    throw notFound(`Integration '${integrationId}' is not active in this space`);
  }
}

/**
 * The limit the definition the run EXECUTES sets on `integrationId`'s `api_call`; a definition
 * that is gone throws, never reads as no limit.
 */
export async function readRunApiAccess(
  integrationId: string,
  run: Pick<RunIntegrationAccessRun, "orgId" | "versionRef"> & { packageId: string | null },
  runId: string,
): Promise<ApiAccess | undefined> {
  const effective = await getRunEffectiveAgent({
    ...run,
    // A deleted agent leaves no package id: the lookup misses and reports it deleted.
    packageId: run.packageId ?? "@deleted/unknown",
  });
  if (effective.status !== "ok") throw runDefinitionGone(effective, runId);
  return readApiAccess(asRecord(effective.manifest.integrations_configuration)[integrationId]);
}

/**
 * The member of the run's bound set that `connectionId` (as the caller supplied it, `param`
 * naming where) designates, else 400: the platform never picks one for the caller.
 */
export function requireRunBoundConnection(
  integrationId: string,
  run: { resolvedConnections: ResolvedConnectionMap | null },
  runId: string,
  connectionId: string | undefined,
  param: string,
): ResolvedConnection {
  const parsed = z.uuid().safeParse(connectionId);
  if (!parsed.success) {
    throw invalidRequest(
      `\`${param}\` is required and must be the uuid of a connection this run bound to ` +
        `'${integrationId}'.`,
      param,
    );
  }
  return requireRunBoundMember({
    runId,
    packageId: integrationId,
    connectionId: parsed.data.toLowerCase(),
    bound: run.resolvedConnections?.[integrationId] ?? [],
    param,
  });
}

/**
 * The run's definition is gone: 409 for both causes, never 410 (load-bearing on the credential
 * routes for "reconnect") nor 404 (already "not a dependency / not active"), the code naming it.
 */
function runDefinitionGone(gone: RunPinnedVersionGone | RunAgentGone, runId: string): ApiError {
  logger.warn("run's executed definition is no longer readable", {
    runId,
    packageId: gone.packageId,
    cause: gone.status,
    ...(gone.status === "version_deleted" ? { versionRef: gone.versionRef } : {}),
  });
  if (gone.status === "agent_deleted") {
    return conflict("run_agent_deleted", runAgentGoneDetail(gone));
  }
  return conflict("run_definition_gone", runPinnedVersionGoneDetail(gone));
}
