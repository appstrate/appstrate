// SPDX-License-Identifier: Apache-2.0

/**
 * The decisions on the tools of a remote integration: which definitions the organization approved
 * (pinned), and which tools are blocked, for one space or for the whole organization. Reads judge
 * against the stored snapshots (a space's: those of the connections the detail view uses; the
 * organization's: all of them); every write here is one the dashboard makes for a person (a
 * recorded listing approves on its own: `integration-tool-admission.ts`).
 */

import { and, count, desc, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { hiddenToolNames, type IntegrationManifest } from "@appstrate/core/integration";
import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import { integrationToolApprovals, integrationToolBlocks } from "@appstrate/db/schema";
import type { Tx } from "../lib/db-helpers.ts";
import { conflict } from "../lib/errors.ts";
import type { Actor } from "../lib/actor.ts";
import {
  listReachableConnections,
  loadManifestOrThrow,
  toolSnapshotConnectionIds,
} from "./integration-connections.ts";
import {
  atLevel,
  declaredToolNames,
  judgedSnapshots,
  planToolAdmission,
  policyOfRows,
  readToolPolicyRows,
  resolveEffectiveToolCatalog,
  toolKey,
  toolPolicyQueries,
  type ListedDefinition,
  type ToolPolicyLevel,
} from "./integration-tool-catalog.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { readToolAdmission } from "./org-package-settings.ts";

export interface ToolPolicyTarget {
  /** Where the decisions are read and blocks written: one space, or the organization (`spaceId` null). */
  level: ToolPolicyLevel;
  packageId: string;
  /** Whose usable connections a space's listing is read through. */
  actor: Actor;
}

/** The organization's own target: the only level that approves. */
export type OrganizationToolPolicyTarget = ToolPolicyTarget & {
  level: { orgId: string; spaceId: null };
};

/** The organization's approvals of the target's integration. */
const approvalsOf = ({ level, packageId }: Pick<ToolPolicyTarget, "level" | "packageId">) =>
  and(
    eq(integrationToolApprovals.orgId, level.orgId),
    eq(integrationToolApprovals.packageId, packageId),
  );
/** The blocks set at the target's own level on its integration. */
const blocksAt = ({ level, packageId }: Pick<ToolPolicyTarget, "level" | "packageId">) =>
  and(
    eq(integrationToolBlocks.orgId, level.orgId),
    atLevel(integrationToolBlocks.spaceId, level.spaceId),
    eq(integrationToolBlocks.packageId, packageId),
  );

/**
 * Every distinct (name, fingerprint) the level can judge against: in a space, what the caller's
 * usable connections last listed, else the shared listing read without a connection; for the
 * organization, every snapshot it recorded.
 */
async function loadListedTools(target: ToolPolicyTarget) {
  const { level, packageId } = target;
  const { orgId, spaceId } = level;
  let manifest;
  let snapshots;
  if (spaceId === null) {
    manifest = await loadManifestOrThrow({ orgId }, packageId);
    snapshots = await readToolSnapshots({ orgId, packageId });
  } else {
    manifest = await loadManifestOrThrow({ orgId, spaceId }, packageId);
    const connections = await listReachableConnections({ spaceId, actor: target.actor }, "usable", [
      packageId,
    ]);
    snapshots = await readToolSnapshots({
      orgId,
      packageId,
      connectionIds: toolSnapshotConnectionIds(manifest, connections),
    });
  }
  snapshots = judgedSnapshots(manifest, snapshots);
  const listed = new Map<string, ListedDefinition>();
  for (const snapshot of snapshots) {
    for (const { name, fingerprint, definition } of snapshot.tools) {
      const key = toolKey({ name, fingerprint });
      const known = listed.get(key);
      if (!known) listed.set(key, { name, fingerprint, definition });
      else known.definition ??= definition;
    }
  }
  // The tool names the platform withholds from every surface.
  return { listed, hidden: hiddenToolNames(manifest), manifest, snapshots };
}

/**
 * What the level can review: the tools listed, the organization's approvals, the blocks holding
 * there, the organization's rule for the tools nobody decided on yet, and each tool of the catalog
 * those listings make as the level's decisions judge it ({@link resolveEffectiveToolCatalog}),
 * with its newest approval, the block deciding it and whether the `auto` rule would approve it.
 */
export async function getToolPolicy(target: ToolPolicyTarget) {
  const [{ listed, manifest, snapshots }, rows, admission] = await Promise.all([
    loadListedTools(target),
    readToolPolicyRows(target.level, target.packageId),
    readToolAdmission(target.level.orgId, target.packageId),
  ]);
  const approvals = rows.approvals.map((a) => ({ ...a, approved_at: a.approved_at.toISOString() }));
  const blocks = rows.blocks.map((b) => ({ ...b, blocked_at: b.blocked_at.toISOString() }));
  const policy = policyOfRows(rows, manifest);
  const catalog = resolveEffectiveToolCatalog({ integration: manifest, policy, snapshots });
  const admitted = new Set(
    planToolAdmission({
      rule: "auto",
      manifest,
      approvals: rows.approvals,
      organizationBlocks: policy.organizationBlocks,
      tools: [...listed.values()],
      listedKeys: new Set(listed.keys()),
    }).approve.map((tool) => tool.name),
  );
  return {
    tool_admission: admission,
    listed: [...listed.values()],
    approvals,
    blocks,
    tools: catalog.map((entry) => {
      // Newest first: the first row of the tool is its latest approval.
      const approval = approvals.find((a) => a.tool_name === entry.name);
      const block = blocks.find((b) => b.tool_name === entry.name && b.level === entry.block_level);
      return {
        ...entry,
        admitted_by_auto: admitted.has(entry.name),
        approval: approval
          ? { approved_by: approval.approved_by, approved_at: approval.approved_at }
          : null,
        block: block
          ? { blocked_by: block.blocked_by, blocked_at: block.blocked_at, level: block.level }
          : null,
      };
    }),
  };
}

const namesOf = (tools: readonly { name: string }[]) => [...new Set(tools.map((t) => t.name))];

/**
 * Serialises the writers of one level's tool approvals and blocks of one integration for the rest
 * of the transaction. The limits are counted over rows that may not exist yet, which no row lock
 * covers: without it two concurrent writers both count under the limit and both insert past it.
 * A space's limit counts the organization's blocks too, and the organization's counts every
 * space's: a space writer holds the organization's lock shared, the organization's writer (an
 * approval, a recorded listing's admission, a block) holds it exclusive, so writers of two spaces
 * never wait on each other.
 */
export async function lockToolPolicy(
  tx: Tx,
  level: ToolPolicyLevel,
  packageId: string,
): Promise<void> {
  const orgKey = `tool-policy:org:${level.orgId}:${packageId}`;
  if (level.spaceId === null) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${orgKey})::bigint)`);
    return;
  }
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${orgKey})::bigint)`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`tool-policy:${level.spaceId}:${packageId}`})::bigint)`,
  );
}

/** The refusal of a space's unblock of a tool the organization blocks. */
const toolGovernedByOrganization = (tools: readonly string[]) =>
  conflict(
    "tool_governed_by_organization",
    `The organization blocks ${tools.join(", ")}: a space cannot lift a block the organization set.`,
    { tools: [...tools] },
  );

/**
 * Approves (pins) for the organization the current definition of listed tools, declared or not,
 * on a closed or an open catalog: from then on the tool runs, in every space, only at an approved
 * definition. Another fingerprint of the same tool stays approved: two instances behind a
 * templated URL each have theirs. Answers the rows it added.
 */
export async function approveTools(
  target: OrganizationToolPolicyTarget,
  tools: readonly { name: string; fingerprint: string }[],
  approvedBy: string,
): Promise<{ toolName: string; fingerprint: string }[]> {
  const { listed, hidden } = await loadListedTools(target);
  const withheld = namesOf(tools.filter((t) => hidden.has(t.name)));
  if (withheld.length > 0) {
    throw conflict(
      "tool_hidden",
      `The platform withholds ${withheld.join(", ")} from every space: a hidden tool cannot be approved.`,
      { tools: withheld },
    );
  }
  const stale = namesOf(tools.filter((t) => !listed.has(toolKey(t))));
  if (stale.length > 0) {
    throw conflict(
      "tool_snapshot_stale",
      `The server no longer lists ${stale.join(", ")} at the definition reviewed: refresh the tool list and review it again.`,
      { tools: stale },
    );
  }
  const distinct = [...new Map(tools.map((t) => [toolKey(t), t])).values()];
  const definitions = distinct.map((t) => listed.get(toolKey(t))!.definition);
  const unreadable = namesOf(distinct.filter((_, i) => definitions[i] === null));
  if (unreadable.length > 0) {
    throw conflict(
      "tool_definition_unavailable",
      `The definition of ${unreadable.join(", ")} was too large to keep: it cannot be reviewed, so it cannot be approved.`,
      { tools: unreadable },
    );
  }
  // Counted and inserted under {@link lockToolPolicy}, so the limit is exact. What a run's spec
  // carries per tool: past it an approval would be silently left out.
  const approved = await db.transaction(async (tx) => {
    await lockToolPolicy(tx, target.level, target.packageId);
    const held = await tx
      .select({
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          approvalsOf(target),
          inArray(
            integrationToolApprovals.toolName,
            distinct.map((t) => t.name),
          ),
        ),
      );
    const fingerprints = new Map<string, Set<string>>();
    for (const { tool_name, fingerprint } of [
      ...held,
      ...distinct.map((t) => ({ tool_name: t.name, fingerprint: t.fingerprint })),
    ]) {
      fingerprints.set(tool_name, (fingerprints.get(tool_name) ?? new Set()).add(fingerprint));
    }
    const overLimit = namesOf(
      distinct.filter((t) => fingerprints.get(t.name)!.size > MAX_APPROVED_FINGERPRINTS_PER_TOOL),
    );
    if (overLimit.length > 0) {
      throw conflict(
        "tool_approvals_limit",
        `At most ${MAX_APPROVED_FINGERPRINTS_PER_TOOL} definitions of one tool can be approved: withdraw one approved definition of ${overLimit.join(", ")} (by fingerprint) or all of them first, then approve the definition to keep.`,
        { tools: overLimit },
      );
    }
    return tx
      .insert(integrationToolApprovals)
      .values(
        distinct.map(({ name, fingerprint }, i) => ({
          orgId: target.level.orgId,
          packageId: target.packageId,
          toolName: name,
          fingerprint,
          definition: definitions[i]!,
          approvedBy,
        })),
      )
      .onConflictDoNothing()
      .returning({
        toolName: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      });
  });
  await settleToolReviews({ orgId: target.level.orgId, packageId: target.packageId });
  return approved;
}

/**
 * Withdraws the organization's approvals of an undeclared tool, all or the one `fingerprint` names;
 * answers the rows withdrawn. A declared tool is refused: the next listing would pin it again.
 */
export async function revokeToolApproval(
  target: Pick<OrganizationToolPolicyTarget, "level" | "packageId">,
  manifest: IntegrationManifest,
  toolName: string,
  fingerprint?: string,
): Promise<{ toolName: string; fingerprint: string }[]> {
  if (declaredToolNames(manifest).includes(toolName)) {
    throw conflict(
      "tool_declared_by_integration",
      `The integration declares ${toolName}: its approval cannot be withdrawn, block the tool instead.`,
      { tools: [toolName] },
    );
  }
  const revoked = await db
    .delete(integrationToolApprovals)
    .where(
      and(
        approvalsOf(target),
        eq(integrationToolApprovals.toolName, toolName),
        fingerprint === undefined
          ? undefined
          : eq(integrationToolApprovals.fingerprint, fingerprint),
      ),
    )
    .returning({
      toolName: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
    });
  // On an open catalog a tool without an approval runs at any definition: none is left to review.
  await settleToolReviews({ orgId: target.level.orgId, packageId: target.packageId });
  return revoked;
}

/**
 * The most tools blocked in one space of the organization if the organization blocked
 * `organizationNames`: those plus the most a space blocks outside them.
 */
async function largestSpaceBlockCount(
  tx: Tx,
  target: Pick<ToolPolicyTarget, "level" | "packageId">,
  organizationNames: readonly string[],
): Promise<number> {
  const [largest] = await tx
    .select({ n: count() })
    .from(integrationToolBlocks)
    .where(
      and(
        eq(integrationToolBlocks.orgId, target.level.orgId),
        eq(integrationToolBlocks.packageId, target.packageId),
        isNotNull(integrationToolBlocks.spaceId),
        notInArray(integrationToolBlocks.toolName, [...organizationNames]),
      ),
    )
    .groupBy(integrationToolBlocks.spaceId)
    .orderBy(desc(count()))
    .limit(1);
  return organizationNames.length + (largest?.n ?? 0);
}

/**
 * Blocks tools at the target's level, declared or not; answers the names newly blocked there. A
 * space has at most `OBSERVED_TOOLS_MAX_COUNT` tools of one integration blocked, its own and the
 * organization's together (the bound a spawn spec carries): past it, `409 tool_blocks_limit`.
 */
export async function blockTools(
  target: Pick<ToolPolicyTarget, "level" | "packageId">,
  names: readonly string[],
  blockedBy: string,
): Promise<string[]> {
  const { level, packageId } = target;
  const wanted = [...new Set(names)];
  const blocked = await db.transaction(async (tx) => {
    await lockToolPolicy(tx, level, packageId);
    const holding = await toolPolicyQueries(tx, level, [packageId]).blocks({
      toolName: integrationToolBlocks.toolName,
      spaceId: integrationToolBlocks.spaceId,
    });
    const own = new Set(holding.filter((r) => r.spaceId === level.spaceId).map((r) => r.toolName));
    const fresh = wanted.filter((name) => !own.has(name));
    const after = [...new Set([...holding.map((r) => r.toolName), ...fresh])];
    const largest =
      level.spaceId === null ? await largestSpaceBlockCount(tx, target, after) : after.length;
    if (largest > OBSERVED_TOOLS_MAX_COUNT) {
      throw conflict(
        "tool_blocks_limit",
        `A space has at most ${OBSERVED_TOOLS_MAX_COUNT} tools of one integration blocked, its own and the organization's together: lift a block before adding another.`,
        { tools: fresh },
      );
    }
    if (fresh.length === 0) return [];
    const inserted = await tx
      .insert(integrationToolBlocks)
      .values(
        fresh.map((toolName) => ({
          spaceId: level.spaceId,
          orgId: level.orgId,
          packageId,
          toolName,
          blockedBy,
        })),
      )
      .onConflictDoNothing()
      .returning({ toolName: integrationToolBlocks.toolName });
    return inserted.map((r) => r.toolName);
  });
  if (level.spaceId === null) await settleToolReviews({ orgId: level.orgId, packageId });
  return blocked;
}

/** Every space's own block of the integration's tools, across the organization. */
export async function readSpaceToolBlocks(orgId: string, packageId: string) {
  const rows = await db
    .select({
      spaceId: integrationToolBlocks.spaceId,
      toolName: integrationToolBlocks.toolName,
      blockedBy: integrationToolBlocks.blockedBy,
      blockedAt: integrationToolBlocks.blockedAt,
    })
    .from(integrationToolBlocks)
    .where(
      and(
        eq(integrationToolBlocks.orgId, orgId),
        eq(integrationToolBlocks.packageId, packageId),
        isNotNull(integrationToolBlocks.spaceId),
      ),
    );
  return rows.map(({ spaceId, ...row }) => ({ spaceId: spaceId!, ...row }));
}

/** Lifts each of `spaceIds`' own block of `toolName`, in one statement: the spaces it lifted one in. */
export async function unblockToolInSpaces(
  orgId: string,
  packageId: string,
  toolName: string,
  spaceIds: readonly string[],
): Promise<string[]> {
  const deleted = await db
    .delete(integrationToolBlocks)
    .where(
      and(
        eq(integrationToolBlocks.orgId, orgId),
        eq(integrationToolBlocks.packageId, packageId),
        eq(integrationToolBlocks.toolName, toolName),
        inArray(integrationToolBlocks.spaceId, [...spaceIds]),
      ),
    )
    .returning({ spaceId: integrationToolBlocks.spaceId });
  return deleted.map((row) => row.spaceId!);
}

/**
 * Lifts the block on a tool set at the target's level; answers whether there was one. A space
 * never lifts the organization's: a space's unblock of a tool only the organization blocks is
 * refused (`409 tool_governed_by_organization`) rather than answered as if it changed something.
 */
export async function unblockTool(
  target: Pick<ToolPolicyTarget, "level" | "packageId">,
  toolName: string,
): Promise<boolean> {
  const deleted = await db
    .delete(integrationToolBlocks)
    .where(and(blocksAt(target), eq(integrationToolBlocks.toolName, toolName)))
    .returning({ id: integrationToolBlocks.id });
  if (deleted.length > 0) return true;
  if (target.level.spaceId !== null) {
    const [organizationBlock] = await db
      .select({ id: integrationToolBlocks.id })
      .from(integrationToolBlocks)
      .where(
        and(
          blocksAt({ level: { ...target.level, spaceId: null }, packageId: target.packageId }),
          eq(integrationToolBlocks.toolName, toolName),
        ),
      )
      .limit(1);
    if (organizationBlock) throw toolGovernedByOrganization([toolName]);
  }
  return false;
}
