// SPDX-License-Identifier: Apache-2.0

/**
 * The decisions on the tools of a remote integration, for one space or for the whole organization:
 * which definitions are approved (pinned), and which tools are blocked. One
 * implementation for both levels; reads judge against the stored snapshots (a space's: those of
 * the connections the detail view uses; the organization's: all of them); every write is one the
 * dashboard makes for a person.
 */

import { and, count, desc, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { hiddenToolNames, resolveEffectiveToolSelection } from "@appstrate/core/integration";
import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolBlocks,
  type ToolDefinition,
} from "@appstrate/db/schema";
import type { Tx } from "../lib/db-helpers.ts";
import { conflict } from "../lib/errors.ts";
import type { SpaceScope } from "../lib/scope.ts";
import type { Actor } from "../lib/actor.ts";
import {
  listReachableConnections,
  loadManifestOrThrow,
  toolSnapshotConnectionIds,
} from "./integration-connections.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import {
  approvedToolStanding,
  atLevel,
  declaredToolNames,
  holdingAt,
  isClosedRemoteCatalog,
  loadToolSpacePolicy,
  namedToolSelection,
  readToolPolicyRows,
  toolPolicyQueries,
  type ToolPolicyLevel,
} from "./integration-tool-catalog.ts";
import { readToolSnapshots } from "./integration-tool-snapshot-reads.ts";

export interface ToolPolicyTarget {
  /** Where the decisions are read and written: one space, or the organization (`spaceId` null). */
  level: ToolPolicyLevel;
  packageId: string;
  /** Whose usable connections a space's listing is read through. */
  actor: Actor;
}

export interface ListedTool {
  name: string;
  fingerprint: string;
  definition: ToolDefinition | null;
}

/** The rows set at the target's own level on its integration. */
const approvalsAt = ({ level, packageId }: Pick<ToolPolicyTarget, "level" | "packageId">) =>
  and(
    eq(integrationToolApprovals.orgId, level.orgId),
    atLevel(integrationToolApprovals.spaceId, level.spaceId),
    eq(integrationToolApprovals.packageId, packageId),
  );
const blocksAt = ({ level, packageId }: Pick<ToolPolicyTarget, "level" | "packageId">) =>
  and(
    eq(integrationToolBlocks.orgId, level.orgId),
    atLevel(integrationToolBlocks.spaceId, level.spaceId),
    eq(integrationToolBlocks.packageId, packageId),
  );

/**
 * Every distinct (name, fingerprint) the level can judge against: in a space, what the caller's
 * usable connections last listed; for the organization, every snapshot it recorded.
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
  const listed = new Map<string, ListedTool>();
  for (const snapshot of snapshots) {
    for (const { name, fingerprint, definition } of snapshot.tools) {
      const key = toolKey({ name, fingerprint });
      const known = listed.get(key);
      if (!known) listed.set(key, { name, fingerprint, definition });
      else known.definition ??= definition;
    }
  }
  // The tool names the platform withholds from every surface.
  return { listed, hidden: hiddenToolNames(manifest) };
}

/** What the level can review: the tools listed, and the approvals and blocks holding there. */
export async function getToolPolicy(target: ToolPolicyTarget) {
  const [{ listed }, { approvals, blocks }] = await Promise.all([
    loadListedTools(target),
    readToolPolicyRows(target.level, target.packageId),
  ]);
  return {
    listed: [...listed.values()],
    approvals: approvals.map((a) => ({ ...a, approved_at: a.approved_at.toISOString() })),
    blocks: blocks.map((b) => ({ ...b, blocked_at: b.blocked_at.toISOString() })),
  };
}

const namesOf = (tools: readonly { name: string }[]) => [...new Set(tools.map((t) => t.name))];

/** One tool at one definition: what an approval and a listing are keyed by. */
const toolKey = ({ name, fingerprint }: { name: string; fingerprint: string }) =>
  `${name}\u0000${fingerprint}`;

/**
 * Serialises the writers of one level's tool approvals and blocks of one integration for the rest
 * of the transaction. The limits are counted over rows that may not exist yet, which no row lock
 * covers: without it two concurrent writers both count under the limit and both insert past it.
 * A space's limit counts the organization's blocks too, and the organization's counts every
 * space's: a space writer holds the organization's lock shared, the organization's writer holds
 * it exclusive, so writers of two spaces never wait on each other.
 */
async function lockToolPolicy(tx: Tx, level: ToolPolicyLevel, packageId: string): Promise<void> {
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

/** The refusal of a space's decision on a tool the organization decides alone. */
const toolGovernedByOrganization = (tools: readonly string[]) =>
  conflict(
    "tool_governed_by_organization",
    `The organization decides ${tools.join(", ")}: a space can neither approve a tool the organization approved nor lift a block the organization set.`,
    { tools: [...tools] },
  );

/**
 * Approves (pins) the current definition of listed tools at the target's level, declared or not,
 * on a closed or an open catalog: from then on the tool runs only at an approved definition.
 * Another fingerprint of the same tool stays approved: two instances behind a templated URL each
 * have theirs. A space cannot approve a tool the organization approved (only the organization's
 * approvals count for it). Answers the rows it added.
 */
export async function approveTools(
  target: ToolPolicyTarget,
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
  return db.transaction(async (tx) => {
    await lockToolPolicy(tx, target.level, target.packageId);
    if (target.level.spaceId !== null) {
      // Read under the organization's lock held shared: no organization approval lands meanwhile.
      const governed = await tx
        .selectDistinct({ toolName: integrationToolApprovals.toolName })
        .from(integrationToolApprovals)
        .where(
          and(
            approvalsAt({ level: { ...target.level, spaceId: null }, packageId: target.packageId }),
            inArray(
              integrationToolApprovals.toolName,
              distinct.map((t) => t.name),
            ),
          ),
        );
      if (governed.length > 0) throw toolGovernedByOrganization(governed.map((r) => r.toolName));
    }
    const held = await tx
      .select({
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          approvalsAt(target),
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
        `At most ${MAX_APPROVED_FINGERPRINTS_PER_TOOL} definitions of one tool can be approved, and withdraw an approved definition of ${overLimit.join(", ")} first (one by fingerprint, or all of them), then approve the definition to keep.`,
        { tools: overLimit },
      );
    }
    return tx
      .insert(integrationToolApprovals)
      .values(
        distinct.map(({ name, fingerprint }, i) => ({
          spaceId: target.level.spaceId,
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
}

/**
 * Withdraws the approvals of the tool set at the target's level, every definition or only the one
 * `fingerprint` names; answers the rows withdrawn.
 */
export async function revokeToolApproval(
  target: Pick<ToolPolicyTarget, "level" | "packageId">,
  toolName: string,
  fingerprint?: string,
): Promise<{ toolName: string; fingerprint: string }[]> {
  return db
    .delete(integrationToolApprovals)
    .where(
      and(
        approvalsAt(target),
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
  return db.transaction(async (tx) => {
    await lockToolPolicy(tx, level, packageId);
    const holding = await toolPolicyQueries(tx, {
      orgId: level.orgId,
      packageId,
      spaces: (column) => holdingAt(column, level.spaceId),
    }).blocks({ toolName: integrationToolBlocks.toolName, spaceId: integrationToolBlocks.spaceId });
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

/**
 * `[integrationId, tool]` for each tool an agent selects that only this space's approval makes
 * usable at all (undeclared, on a closed remote catalog): what an export carries out of the space
 * without the approval that backs it. A pinned declared tool runs elsewhere without one, and a tool
 * the organization approved stays approved in any space of the organization. The
 * selection is the one a run spawns with ({@link namedToolSelection}): a wildcard on a closed
 * remote catalog names every approved tool, and `default_tools` stand when the agent wrote none.
 */
export async function selectedApprovedTools(
  scope: SpaceScope,
  agentManifest: Record<string, unknown>,
): Promise<[integrationId: string, tool: string][]> {
  const perIntegration = await Promise.all(
    parseManifestIntegrations(agentManifest).map(async (entry) => {
      const read = await readIntegrationManifestForConnect(scope, entry.id);
      if (!read.ok) return [];
      if (!isClosedRemoteCatalog(read.manifest)) return [];
      const policy = await loadToolSpacePolicy(scope, entry.id, read.manifest);
      const { standing } = await approvedToolStanding({
        orgId: scope.orgId,
        packageId: entry.id,
        manifest: read.manifest,
        policy,
      });
      // An organization approval holds in every space of the organization: not this space's to carry.
      const governed = new Set(policy.organizationApprovals.map((a) => a.tool_name));
      const declared = new Set(declaredToolNames(read.manifest));
      const selection = resolveEffectiveToolSelection(entry.tools, read.manifest);
      return namedToolSelection(read.manifest, selection, policy)
        .filter((tool) => standing.has(tool) && !declared.has(tool) && !governed.has(tool))
        .map((tool): [string, string] => [entry.id, tool]);
    }),
  );
  return perIntegration.flat();
}
