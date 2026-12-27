// SPDX-License-Identifier: Apache-2.0

/** What a recorded listing approves on its own for the organization (`TOOL_ADMISSIONS`). */

import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { getErrorMessage } from "@appstrate/core/errors";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolBlocks,
  orgPackageSettings,
  type ToolAdmission,
} from "@appstrate/db/schema";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { logger } from "../lib/logger.ts";
import type { AppEnv } from "../types/index.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import {
  planToolAdmission,
  toolKey,
  toolPolicyQueries,
  type ListedDefinition,
} from "./integration-tool-catalog.ts";
import { lockToolPolicy } from "./integration-tool-policy.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { readToolAdmission } from "./org-package-settings.ts";
import { lockPlaceablePackage } from "./space-packages.ts";
import { recordAudit, recordAuditFromContext } from "./audit.ts";

const listedKeysOf = (snapshots: readonly { tools: readonly ListedDefinition[] }[]) =>
  new Set(snapshots.flatMap((s) => s.tools.map(toolKey)));

/** {@link planToolAdmission} on the organization's rule and decisions, read through `executor`. */
async function admissionPlan(
  executor: DbOrTx,
  orgId: string,
  packageId: string,
  manifest: IntegrationManifest,
  tools: readonly ListedDefinition[],
  listedKeys: ReadonlySet<string>,
) {
  const query = toolPolicyQueries(executor, { orgId, spaceId: null }, [packageId]);
  const [rule, approvals, blocked] = await Promise.all([
    readToolAdmission(orgId, packageId, executor),
    query.approvals({
      id: integrationToolApprovals.id,
      tool_name: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
      approved_by: integrationToolApprovals.approvedBy,
    }),
    query.blocks({ toolName: integrationToolBlocks.toolName }),
  ]);
  return planToolAdmission({
    rule,
    manifest,
    approvals,
    organizationBlocks: blocked.map((b) => b.toolName),
    tools,
    listedKeys,
  });
}

/** Writes in `tx`, under the organization's tool-policy lock, what `tools` admits; answers the rows added. */
async function admitLocked(
  tx: Tx,
  orgId: string,
  packageId: string,
  manifest: IntegrationManifest,
  tools: readonly ListedDefinition[],
  listedKeys: ReadonlySet<string>,
) {
  const { approve, stale } = await admissionPlan(tx, orgId, packageId, manifest, tools, listedKeys);
  if (stale.length > 0) {
    await tx.delete(integrationToolApprovals).where(
      inArray(
        integrationToolApprovals.id,
        stale.map((a) => a.id),
      ),
    );
  }
  if (approve.length === 0) return [];
  return tx
    .insert(integrationToolApprovals)
    .values(
      approve.map((tool) => ({
        orgId,
        packageId,
        toolName: tool.name,
        fingerprint: tool.fingerprint,
        definition: tool.definition,
        approvedBy: null,
      })),
    )
    .onConflictDoNothing()
    .returning({
      toolName: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
    });
}

const auditAdmitted = (
  orgId: string,
  packageId: string,
  admitted: readonly { toolName: string; fingerprint: string }[],
) =>
  recordAudit(
    admitted.map((entry) => ({
      orgId,
      actorType: "system",
      action: "integration.tool.approved",
      resourceType: "integration",
      resourceId: packageId,
      after: { ...entry, level: "organization", automatic: true },
    })),
  );

/**
 * Approves for the organization, with no author, what one recorded listing admits. A tool already
 * holding approvals keeps its human ones; its automatic ones at a definition no snapshot lists any
 * more are replaced, and one that would exceed the per-tool limit stays pending. Answers whether it
 * approved any. Never throws: the listing is recorded either way, and what is left waits for a
 * review.
 */
export async function admitListedTools(params: {
  orgId: string;
  packageId: string;
  tools: readonly ListedDefinition[];
}): Promise<boolean> {
  const { orgId, packageId } = params;
  try {
    const read = await readIntegrationManifestForConnect({ orgId }, packageId);
    if (!read.ok) return false;
    // Read without the lock first: most listings admit nothing, and the lock is exclusive. With no
    // other listing known, this plan admits at least what the locked one does.
    const unlocked = await admissionPlan(
      db,
      orgId,
      packageId,
      read.manifest,
      params.tools,
      new Set(),
    );
    if (unlocked.approve.length === 0) return false;
    const admitted = await db.transaction(async (tx) => {
      await lockToolPolicy(tx, { orgId, spaceId: null }, packageId);
      const listedKeys = listedKeysOf(await readToolSnapshots({ orgId, packageId }, tx));
      return admitLocked(tx, orgId, packageId, read.manifest, params.tools, listedKeys);
    });
    await auditAdmitted(orgId, packageId, admitted);
    return admitted.length > 0;
  } catch (err) {
    logger.warn("listed tools not admitted", { orgId, packageId, error: getErrorMessage(err) });
    return false;
  }
}

/**
 * Sets the integration's rule and, when it changed, applies it in the same transaction to every
 * listing the organization holds, as a new listing would be; a stricter rule withdraws nothing.
 * Lock order: the `packages` row FOR SHARE, the settings row (as `updateOrgPackageSettings`), then
 * the tool-policy lock.
 */
export async function setToolAdmission(
  c: Context<AppEnv>,
  target: { orgId: string; packageId: string; manifest: IntegrationManifest },
  admission: ToolAdmission,
): Promise<void> {
  const { orgId, packageId, manifest } = target;
  const { before, admitted } = await db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    let before = await readToolAdmission(orgId, packageId, tx, "update");
    if (before === admission) return { before, admitted: [] };
    const [created] = await tx
      .insert(orgPackageSettings)
      .values({ orgId, packageId })
      .onConflictDoNothing()
      .returning({ orgId: orgPackageSettings.orgId });
    if (!created) before = await readToolAdmission(orgId, packageId, tx, "update");
    if (before === admission) return { before, admitted: [] };
    await tx
      .update(orgPackageSettings)
      .set({ toolAdmission: admission, updatedAt: new Date() })
      .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)));
    await lockToolPolicy(tx, { orgId, spaceId: null }, packageId);
    const admitted: { toolName: string; fingerprint: string }[] = [];
    const snapshots = await readToolSnapshots({ orgId, packageId }, tx);
    const listedKeys = listedKeysOf(snapshots);
    for (const { tools } of snapshots) {
      admitted.push(...(await admitLocked(tx, orgId, packageId, manifest, tools, listedKeys)));
    }
    return { before, admitted };
  });
  if (before === admission) return;
  await recordAuditFromContext(c, {
    action: "integration.tool_admission.updated",
    resourceType: "integration",
    resourceId: packageId,
    before: { toolAdmission: before },
    after: { toolAdmission: admission },
  });
  await auditAdmitted(orgId, packageId, admitted);
  await settleToolReviews({ orgId, packageId });
}
