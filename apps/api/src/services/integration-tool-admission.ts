// SPDX-License-Identifier: Apache-2.0

/** What a recorded listing approves on its own for the organization (`TOOL_ADMISSIONS`). */

import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { hiddenToolNames, toolKind, type IntegrationManifest } from "@appstrate/core/integration";
import { getErrorMessage } from "@appstrate/core/errors";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolBlocks,
  orgPackageSettings,
  type ToolAdmission,
  type ToolDefinition,
} from "@appstrate/db/schema";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { logger } from "../lib/logger.ts";
import type { AppEnv } from "../types/index.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import {
  declaredToolNames,
  isClosedRemoteCatalog,
  toolPolicyQueries,
} from "./integration-tool-catalog.ts";
import { lockToolPolicy, toolKey } from "./integration-tool-policy.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { readToolAdmission } from "./org-package-settings.ts";
import { lockPlaceablePackage } from "./space-packages.ts";
import { recordAudit, recordAuditFromContext } from "./audit.ts";

interface ListedDefinition {
  name: string;
  fingerprint: string;
  /** Null past the snapshot's size cap: a definition nobody can review is never approved. */
  definition: ToolDefinition | null;
}
type Candidate = ListedDefinition & { definition: ToolDefinition };

/** The listed tools that may be admitted: on a closed catalog, readable and not hidden. */
function candidatesOf(manifest: IntegrationManifest, tools: readonly ListedDefinition[]) {
  if (!isClosedRemoteCatalog(manifest)) return [];
  const hidden = hiddenToolNames(manifest);
  return tools.filter((t): t is Candidate => t.definition !== null && !hidden.has(t.name));
}

/**
 * What the organization's decisions, read through `executor`, admit of `candidates`: `fresh` hold
 * no approval (a declared tool's first definition, or what the rule admits), `changed` hold
 * approvals at other definitions only and the rule admits them.
 */
async function admissionPlan(
  executor: DbOrTx,
  orgId: string,
  packageId: string,
  manifest: IntegrationManifest,
  candidates: readonly Candidate[],
) {
  const query = toolPolicyQueries(executor, { orgId, spaceId: null }, packageId);
  const [rule, held, blocked] = await Promise.all([
    readToolAdmission(orgId, packageId, executor),
    query.approvals({
      id: integrationToolApprovals.id,
      toolName: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
      approvedBy: integrationToolApprovals.approvedBy,
    }),
    query.blocks({ toolName: integrationToolBlocks.toolName }),
  ]);
  const declared = new Set(declaredToolNames(manifest));
  const organizationBlocks = new Set(blocked.map((b) => b.toolName));
  const approvalsOf = (name: string) => held.filter((a) => a.toolName === name);
  const fresh: Candidate[] = [];
  const changed: Candidate[] = [];
  for (const tool of candidates) {
    if (organizationBlocks.has(tool.name)) continue;
    const approvals = approvalsOf(tool.name);
    if (approvals.some((a) => a.fingerprint === tool.fingerprint)) continue;
    const admits =
      rule === "auto" || (rule === "read_only" && toolKind(tool.definition.annotations) === "read");
    if (approvals.length === 0) {
      if (declared.has(tool.name) || admits) fresh.push(tool);
    } else if (admits) changed.push(tool);
  }
  return { fresh, changed, approvalsOf };
}

/** Writes in `tx`, under the organization's tool-policy lock, what `tools` admits; answers the rows added. */
async function admitLocked(
  tx: Tx,
  orgId: string,
  packageId: string,
  manifest: IntegrationManifest,
  tools: readonly ListedDefinition[],
) {
  const plan = await admissionPlan(tx, orgId, packageId, manifest, candidatesOf(manifest, tools));
  // A changed tool's automatic approvals still standing for another listing (two instances
  // behind a templated URL) stay; the others are replaced by the definition listed now.
  const stale: string[] = [];
  const approve = [...plan.fresh];
  if (plan.changed.length > 0) {
    const listedElsewhere = new Set(
      (await readToolSnapshots({ orgId, packageId }, tx)).flatMap((s) => s.tools.map(toolKey)),
    );
    for (const tool of plan.changed) {
      const approvals = plan.approvalsOf(tool.name);
      const dropped = approvals.filter(
        (a) =>
          a.approvedBy === null &&
          !listedElsewhere.has(toolKey({ name: a.toolName, fingerprint: a.fingerprint })),
      );
      if (approvals.length - dropped.length >= MAX_APPROVED_FINGERPRINTS_PER_TOOL) continue;
      stale.push(...dropped.map((a) => a.id));
      approve.push(tool);
    }
  }
  if (stale.length > 0) {
    await tx.delete(integrationToolApprovals).where(inArray(integrationToolApprovals.id, stale));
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
 * more are replaced, and one that would exceed {@link MAX_APPROVED_FINGERPRINTS_PER_TOOL} stays
 * pending. Never throws: the listing is recorded either way, and what is left waits for a review.
 */
export async function admitListedTools(params: {
  orgId: string;
  packageId: string;
  tools: readonly ListedDefinition[];
}): Promise<void> {
  const { orgId, packageId } = params;
  try {
    const read = await readIntegrationManifestForConnect({ orgId }, packageId);
    if (!read.ok) return;
    const candidates = candidatesOf(read.manifest, params.tools);
    if (candidates.length === 0) return;
    // Read without the lock first: most listings admit nothing, and the lock is exclusive.
    const unlocked = await admissionPlan(db, orgId, packageId, read.manifest, candidates);
    if (unlocked.fresh.length === 0 && unlocked.changed.length === 0) return;
    const admitted = await db.transaction(async (tx) => {
      await lockToolPolicy(tx, { orgId, spaceId: null }, packageId);
      return admitLocked(tx, orgId, packageId, read.manifest, params.tools);
    });
    await auditAdmitted(orgId, packageId, admitted);
  } catch (err) {
    logger.warn("listed tools not admitted", { orgId, packageId, error: getErrorMessage(err) });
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
    for (const snapshot of await readToolSnapshots({ orgId, packageId }, tx)) {
      admitted.push(...(await admitLocked(tx, orgId, packageId, manifest, snapshot.tools)));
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
}
