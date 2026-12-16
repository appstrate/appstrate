// SPDX-License-Identifier: Apache-2.0

/**
 * What a recorded listing approves on its own, for the organization, among the tools of a closed
 * remote catalog that hold no approval at the definition listed: a declared tool's first definition
 * (trust on first use), and what the integration's `tool_admission` rule admits of the others (an
 * undeclared tool, or a tool listed at a definition nobody approved). What it leaves is pending:
 * the review notice asks the organization to decide.
 */

import { and, eq, inArray, isNull } from "drizzle-orm";
import { hiddenToolNames } from "@appstrate/core/integration";
import { getErrorMessage } from "@appstrate/core/errors";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolBlocks,
  type ToolAdmission,
  type ToolDefinition,
} from "@appstrate/db/schema";
import { logger } from "../lib/logger.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import { declaredToolNames, isClosedRemoteCatalog } from "./integration-tool-catalog.ts";
import { lockToolPolicy } from "./integration-tool-policy.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { readToolAdmission } from "./org-package-settings.ts";
import { recordAudit } from "./audit.ts";

interface ListedDefinition {
  name: string;
  fingerprint: string;
  /** Null past the snapshot's size cap: a definition nobody can review is never approved. */
  definition: ToolDefinition | null;
}

/** The server annotates the tool read-only and not destructive (MCP `ToolAnnotations`). */
function isReadOnlyDefinition(definition: ToolDefinition): boolean {
  const annotations = definition.annotations;
  if (typeof annotations !== "object" || annotations === null) return false;
  const hints = annotations as Record<string, unknown>;
  return hints.readOnlyHint === true && hints.destructiveHint !== true;
}

/** Whether `rule` approves a definition nobody decided on, whatever the manifest declares. */
function ruleAdmits(rule: ToolAdmission, definition: ToolDefinition): boolean {
  return rule === "auto" || (rule === "read_only" && isReadOnlyDefinition(definition));
}

/**
 * Approves for the organization, with no author, what `tools` (one listing, as stored) admits.
 * Skipped on an open catalog (its tools need no approval) and for a hidden or organization-blocked
 * tool. A tool already holding approvals keeps its human ones; its automatic ones at a definition
 * no snapshot of the organization lists any more are replaced, and one that would exceed
 * {@link MAX_APPROVED_FINGERPRINTS_PER_TOOL} stays pending. Written under the organization's
 * tool-policy lock, as a person's approval is. Never throws: the listing is recorded either way,
 * and what was not approved waits for a review.
 */
export async function admitListedTools(params: {
  orgId: string;
  packageId: string;
  tools: readonly ListedDefinition[];
}): Promise<void> {
  const { orgId, packageId } = params;
  try {
    const read = await readIntegrationManifestForConnect({ orgId }, packageId);
    if (!read.ok || !isClosedRemoteCatalog(read.manifest)) return;
    const hidden = hiddenToolNames(read.manifest);
    const candidates = params.tools.filter(
      (t): t is ListedDefinition & { definition: ToolDefinition } =>
        t.definition !== null && !hidden.has(t.name),
    );
    if (candidates.length === 0) return;
    const declared = new Set(declaredToolNames(read.manifest));
    const names = candidates.map((t) => t.name);

    const admitted = await db.transaction(async (tx) => {
      await lockToolPolicy(tx, { orgId, spaceId: null }, packageId);
      const [rule, held, blocked] = await Promise.all([
        readToolAdmission(orgId, packageId, tx),
        tx
          .select({
            id: integrationToolApprovals.id,
            toolName: integrationToolApprovals.toolName,
            fingerprint: integrationToolApprovals.fingerprint,
            approvedBy: integrationToolApprovals.approvedBy,
          })
          .from(integrationToolApprovals)
          .where(
            and(
              eq(integrationToolApprovals.orgId, orgId),
              eq(integrationToolApprovals.packageId, packageId),
              inArray(integrationToolApprovals.toolName, names),
            ),
          ),
        tx
          .select({ toolName: integrationToolBlocks.toolName })
          .from(integrationToolBlocks)
          .where(
            and(
              eq(integrationToolBlocks.orgId, orgId),
              eq(integrationToolBlocks.packageId, packageId),
              isNull(integrationToolBlocks.spaceId),
              inArray(integrationToolBlocks.toolName, names),
            ),
          ),
      ]);
      const organizationBlocks = new Set(blocked.map((b) => b.toolName));
      const approvalsOf = (name: string) => held.filter((a) => a.toolName === name);

      const changed: typeof candidates = [];
      const fresh: typeof candidates = [];
      for (const tool of candidates) {
        if (organizationBlocks.has(tool.name)) continue;
        const approvals = approvalsOf(tool.name);
        if (approvals.some((a) => a.fingerprint === tool.fingerprint)) continue;
        if (approvals.length === 0 && declared.has(tool.name)) fresh.push(tool);
        else if (ruleAdmits(rule, tool.definition))
          (approvals.length === 0 ? fresh : changed).push(tool);
      }
      if (fresh.length === 0 && changed.length === 0) return [];

      // A changed tool's automatic approvals still standing for another listing (two instances
      // behind a templated URL) stay; the others are replaced by the definition listed now.
      const stale: string[] = [];
      const replacing: typeof candidates = [];
      if (changed.length > 0) {
        const listedElsewhere = new Set(
          (await readToolSnapshots({ orgId, packageId }, tx)).flatMap((snapshot) =>
            snapshot.tools.map((t) => `${t.name}\u0000${t.fingerprint}`),
          ),
        );
        for (const tool of changed) {
          const approvals = approvalsOf(tool.name);
          const dropped = approvals.filter(
            (a) =>
              a.approvedBy === null && !listedElsewhere.has(`${a.toolName}\u0000${a.fingerprint}`),
          );
          if (approvals.length - dropped.length >= MAX_APPROVED_FINGERPRINTS_PER_TOOL) continue;
          stale.push(...dropped.map((a) => a.id));
          replacing.push(tool);
        }
      }
      if (stale.length > 0) {
        await tx
          .delete(integrationToolApprovals)
          .where(inArray(integrationToolApprovals.id, stale));
      }
      const approve = [...fresh, ...replacing];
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
    });
    await recordAudit(
      admitted.map((entry) => ({
        orgId,
        actorType: "system",
        action: "integration.tool.approved",
        resourceType: "integration",
        resourceId: packageId,
        after: { ...entry, level: "organization", automatic: true },
      })),
    );
  } catch (err) {
    logger.warn("listed tools not admitted", { orgId, packageId, error: getErrorMessage(err) });
  }
}

/**
 * Offers each listing the organization holds of the integration to {@link admitListedTools} again,
 * one after the other: after its `tool_admission` rule changed, what the rule now admits among the
 * tools waiting is approved, as the next listing would have.
 */
export async function admitSnapshotTools(params: {
  orgId: string;
  packageId: string;
}): Promise<void> {
  for (const snapshot of await readToolSnapshots(params)) {
    await admitListedTools({ ...params, tools: snapshot.tools });
  }
}
