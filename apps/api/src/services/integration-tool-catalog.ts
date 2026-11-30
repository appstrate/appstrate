// SPDX-License-Identifier: Apache-2.0

/**
 * The tool catalog an integration really offers in a space, judged against the approvals and
 * blocks holding there. Every reader of "which tools may be used" goes through here.
 */

import { and, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { PgColumn, SelectedFields } from "drizzle-orm/pg-core";
import { isToolsWildcard } from "@appstrate/core/dependencies";
import {
  allowsUndeclaredTools,
  hiddenToolNames,
  resolveIntegrationToolCatalog,
  type IntegrationManifest,
  type IntegrationToolCatalogEntry,
} from "@appstrate/core/integration";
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
import { ApiError } from "../lib/errors.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { syntheticToolNames } from "./integration-manifest-helpers.ts";
import { type ToolSnapshot, readToolSnapshots } from "./integration-tool-snapshot-reads.ts";

/** Where a policy row applies: one space, or (`spaceId` null) every space of the organization. */
export interface ToolPolicyLevel {
  orgId: string;
  spaceId: string | null;
}

type ToolPolicyLevelName = "space" | "organization";

export const levelName = (spaceId: string | null): ToolPolicyLevelName =>
  spaceId === null ? "organization" : "space";

/** The rows set at exactly `spaceId`'s level: that space's, or the organization's (`null`). */
export const atLevel = (column: PgColumn, spaceId: string | null): SQL =>
  spaceId === null ? isNull(column) : eq(column, spaceId);

/** The rows that hold at a level: a space's own and the organization's; the organization's alone. */
export const holdingAt = (column: PgColumn, spaceId: string | null): SQL =>
  spaceId === null ? isNull(column) : or(eq(column, spaceId), isNull(column))!;

/** The approvals (newest first) and blocks of `packageId` whose level `spaces` keeps. */
export function toolPolicyQueries(
  executor: Pick<typeof db, "select">,
  where: { orgId: string; packageId: string; spaces: (column: PgColumn) => SQL },
) {
  return {
    approvals: <T extends SelectedFields>(fields: T) =>
      executor
        .select(fields)
        .from(integrationToolApprovals)
        .where(
          and(
            eq(integrationToolApprovals.orgId, where.orgId),
            where.spaces(integrationToolApprovals.spaceId),
            eq(integrationToolApprovals.packageId, where.packageId),
          ),
        )
        .$dynamic()
        .orderBy(desc(integrationToolApprovals.approvedAt)),
    blocks: <T extends SelectedFields>(fields: T) =>
      executor
        .select(fields)
        .from(integrationToolBlocks)
        .where(
          and(
            eq(integrationToolBlocks.orgId, where.orgId),
            where.spaces(integrationToolBlocks.spaceId),
            eq(integrationToolBlocks.packageId, where.packageId),
          ),
        ),
  };
}

/**
 * The approvals that count among `rows`: when the organization approved a tool, only its approvals
 * count for that tool, in every space. The one place that rule lives.
 */
function countingApprovals<T extends { spaceId: string | null; tool_name: string }>(
  rows: readonly T[],
): T[] {
  const governed = new Set(rows.filter((r) => r.spaceId === null).map((r) => r.tool_name));
  return rows.filter((r) => r.spaceId === null || !governed.has(r.tool_name));
}

interface ToolPolicyRows {
  approvals: {
    tool_name: string;
    fingerprint: string;
    approved_at: Date;
    definition: ToolDefinition;
    approved_by: string | null;
    level: ToolPolicyLevelName;
  }[];
  blocks: {
    tool_name: string;
    blocked_by: string | null;
    blocked_at: Date;
    level: ToolPolicyLevelName;
  }[];
}

/**
 * The names and fingerprints holding in every space of `spaceIds`, unjudged: the lean read of the
 * enforcement paths, which never need a definition.
 */
async function readRawToolPolicyForSpaces(
  orgId: string,
  spaceIds: readonly string[],
  packageId: string,
): Promise<Map<string, ToolSpacePolicy>> {
  if (spaceIds.length === 0) return new Map();
  const bySpace = new Map(
    spaceIds.map((id) => [
      id,
      {
        approvals: [] as { tool_name: string; fingerprint: string }[],
        organizationApprovals: [] as { tool_name: string; fingerprint: string }[],
        blocks: new Set<string>(),
        organizationBlocks: new Set<string>(),
      },
    ]),
  );
  const query = toolPolicyQueries(db, {
    orgId,
    packageId,
    spaces: (column) => or(inArray(column, [...spaceIds]), isNull(column))!,
  });
  const [approvals, blocks] = await Promise.all([
    query.approvals({
      spaceId: integrationToolApprovals.spaceId,
      tool_name: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
    }),
    query.blocks({
      spaceId: integrationToolBlocks.spaceId,
      tool_name: integrationToolBlocks.toolName,
    }),
  ]);
  const holders = (spaceId: string | null) =>
    spaceId === null
      ? [...bySpace.values()]
      : [bySpace.get(spaceId)].filter((p) => p !== undefined);
  for (const { spaceId, tool_name, fingerprint } of countingApprovals(approvals)) {
    for (const policy of holders(spaceId)) {
      policy.approvals.push({ tool_name, fingerprint });
      if (spaceId === null) policy.organizationApprovals.push({ tool_name, fingerprint });
    }
  }
  for (const { spaceId, tool_name } of blocks) {
    for (const policy of holders(spaceId)) {
      policy.blocks.add(tool_name);
      if (spaceId === null) policy.organizationBlocks.add(tool_name);
    }
  }
  return new Map(
    [...bySpace].map(([id, p]) => [
      id,
      {
        approvals: p.approvals,
        organizationApprovals: p.organizationApprovals,
        blocks: [...p.blocks],
        organizationBlocks: [...p.organizationBlocks],
      },
    ]),
  );
}

/** The rows holding at a level, definitions and authors included: what the review surface shows. */
export async function readToolPolicyRows(
  level: ToolPolicyLevel,
  packageId: string,
): Promise<ToolPolicyRows> {
  const query = toolPolicyQueries(db, {
    orgId: level.orgId,
    packageId,
    spaces: (column) => holdingAt(column, level.spaceId),
  });
  const [approvals, blocks] = await Promise.all([
    query.approvals({
      tool_name: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
      approved_at: integrationToolApprovals.approvedAt,
      definition: integrationToolApprovals.definition,
      approved_by: integrationToolApprovals.approvedBy,
      spaceId: integrationToolApprovals.spaceId,
    }),
    query.blocks({
      tool_name: integrationToolBlocks.toolName,
      blocked_by: integrationToolBlocks.blockedBy,
      blocked_at: integrationToolBlocks.blockedAt,
      spaceId: integrationToolBlocks.spaceId,
    }),
  ]);
  return {
    approvals: countingApprovals(approvals).map(({ spaceId, ...row }) => ({
      ...row,
      level: levelName(spaceId),
    })),
    blocks: blocks.map(({ spaceId, ...row }) => ({ ...row, level: levelName(spaceId) })),
  };
}

/** An approval of a tool the manifest hides stands for nothing, even one recorded before it changed. */
export function judgeToolSpacePolicy(
  raw: ToolSpacePolicy,
  manifest: IntegrationManifest,
): ToolSpacePolicy {
  const hidden = hiddenToolNames(manifest);
  return { ...raw, approvals: raw.approvals.filter((a) => !hidden.has(a.tool_name)) };
}

/** The judged policy of every space in `spaceIds`, the organization's decisions included. */
export async function loadToolSpacePoliciesForSpaces(
  orgId: string,
  spaceIds: readonly string[],
  packageId: string,
  manifest: IntegrationManifest,
): Promise<Map<string, ToolSpacePolicy>> {
  const raw = await readRawToolPolicyForSpaces(orgId, spaceIds, packageId);
  return new Map([...raw].map(([id, policy]) => [id, judgeToolSpacePolicy(policy, manifest)]));
}

/** The judged policy of one space. */
export async function loadToolSpacePolicy(
  scope: SpaceScope,
  packageId: string,
  manifest: IntegrationManifest,
): Promise<ToolSpacePolicy> {
  const policies = await loadToolSpacePoliciesForSpaces(
    scope.orgId,
    [scope.spaceId],
    packageId,
    manifest,
  );
  return policies.get(scope.spaceId)!;
}

/** The refusal of a tool the space blocked, whichever door the call came through. */
export function toolBlockedInSpace(integrationId: string, toolName: string): ApiError {
  return new ApiError({
    status: 403,
    code: "tool_blocked_in_space",
    title: "Tool Blocked In This Space",
    detail: `Tool '${toolName}' of integration '${integrationId}' is blocked in this space.`,
  });
}

/**
 * What the blocks take away from one `api_call` config: blocking the call removes its upload too (an
 * upload dispatches through its call); blocking the upload alone leaves the call.
 */
export function apiCallBlocks(
  cfg: { toolName: string; uploadToolName?: string; uploadProtocols: readonly string[] },
  blocks: readonly string[],
): { callBlocked: boolean; uploadBlocked: boolean } {
  const callBlocked = blocks.includes(cfg.toolName);
  const uploadBlocked =
    callBlocked ||
    (cfg.uploadProtocols.length > 0 &&
      cfg.uploadToolName !== undefined &&
      blocks.includes(cfg.uploadToolName));
  return { callBlocked, uploadBlocked };
}

/** The refusal of raw HTTP to a remote integration's MCP endpoint: its tools are the way in. */
export function remoteMcpEndpointNotProxied(integrationId: string): ApiError {
  return new ApiError({
    status: 403,
    code: "remote_mcp_endpoint_not_proxied",
    title: "Remote MCP Endpoint Not Proxied",
    detail: `The MCP endpoint of integration '${integrationId}' is reachable through its tools only, which apply this space's tool policy.`,
  });
}

/**
 * Tool name → its approved fingerprints, newest first, capped as a spawn spec carries them so a
 * concurrent approval past the limit never produces a spec the sidecar refuses.
 */
export function approvedFingerprintsByTool(policy: ToolSpacePolicy): Map<string, string[]> {
  const byTool = new Map<string, string[]>();
  for (const { tool_name, fingerprint } of policy.approvals) {
    const held = byTool.get(tool_name) ?? [];
    if (held.length < MAX_APPROVED_FINGERPRINTS_PER_TOOL)
      byTool.set(tool_name, [...held, fingerprint]);
  }
  return byTool;
}

/** The tools the space approved a definition of, blocked or not. */
export function allApprovedToolNames(policy: ToolSpacePolicy): Set<string> {
  return new Set(policy.approvals.map((a) => a.tool_name));
}

/** The tools the space approved a definition of and does not block. */
export function unblockedApprovedToolNames(policy: ToolSpacePolicy): Set<string> {
  const blocked = new Set(policy.blocks);
  return new Set([...allApprovedToolNames(policy)].filter((name) => !blocked.has(name)));
}

export const declaredToolNames = (manifest: IntegrationManifest): string[] =>
  resolveIntegrationToolCatalog({ integration: manifest }).map((e) => e.name);

/** The names among `names` that `manifest` neither declares nor hides: the ones a space may approve. */
export function undeclaredToolNames(
  manifest: IntegrationManifest,
  names: Iterable<string>,
): string[] {
  const declared = new Set(declaredToolNames(manifest));
  const hidden = hiddenToolNames(manifest);
  return [...names].filter((name) => !declared.has(name) && !hidden.has(name));
}

/** A remote server whose undeclared tools need an approval to run at all. */
export const isClosedRemoteCatalog = (manifest: IntegrationManifest): boolean =>
  manifest.source?.kind === "remote" && !allowsUndeclaredTools(manifest);

/**
 * The tool names an agent's selection names. A wildcard on a closed remote catalog names what the
 * manifest declares plus what the space approved, less the platform's own tools; elsewhere none.
 */
export function namedToolSelection(
  manifest: IntegrationManifest,
  selection: readonly string[] | "*" | undefined,
  policy: ToolSpacePolicy,
): readonly string[] {
  if (!isToolsWildcard(selection)) return selection ?? [];
  if (!isClosedRemoteCatalog(manifest)) return [];
  const platformTools = syntheticToolNames(manifest);
  const declared = declaredToolNames(manifest);
  const approved = [...unblockedApprovedToolNames(policy)].filter((n) => !declared.includes(n));
  return [...declared, ...approved.slice(0, OBSERVED_TOOLS_MAX_COUNT)].filter(
    (name) => !platformTools.has(name),
  );
}

type EffectiveToolStatus = "available" | "missing" | "pending" | "blocked";
/** `declared`: in the manifest's catalog; `approved`: undeclared, approved in the space; `listed`: only the server lists it. */
type EffectiveToolOrigin = "declared" | "approved" | "listed";

export interface EffectiveToolEntry extends IntegrationToolCatalogEntry {
  status: EffectiveToolStatus;
  origin: EffectiveToolOrigin;
  /** Holding an approval: a listed fingerprint is not approved. Declared, holding none: a listed definition changed. */
  modified: boolean;
  /** A `blocked` tool: who blocked it (the organization when both levels did). */
  block_level?: ToolPolicyLevelName;
  /** A tool holding an approval: the level whose approvals count for it (the organization's when it holds any). */
  approval_level?: ToolPolicyLevelName;
}

/** The decisions holding in a space on one integration's tools (its own and the organization's), judged against its manifest. */
export interface ToolSpacePolicy {
  /** The approvals that count: for a tool the organization approved, only the organization's. */
  approvals: readonly { tool_name: string; fingerprint: string }[];
  organizationApprovals: readonly { tool_name: string; fingerprint: string }[];
  blocks: readonly string[];
  /** The subset of `blocks` the organization set: a space cannot lift them. */
  organizationBlocks: readonly string[];
}

export interface ToolSnapshotView {
  tools: readonly {
    name: string;
    fingerprint: string;
    changed_at: string | null;
    /** What the server listed; absent past the snapshot's size cap. */
    definition?: { description?: unknown } | null;
  }[];
  truncated: boolean;
}

interface ResolveEffectiveToolCatalogInput {
  integration: IntegrationManifest;
  /** Judged by {@link loadToolSpacePolicy}; `null`: no space context, nothing approved or blocked. */
  policy: ToolSpacePolicy | null;
  snapshots: readonly ToolSnapshotView[];
}

/**
 * A listed tool holding an approval is available only at an approved definition; one holding none
 * is available when declared or on an open catalog, pending otherwise. Declared tools first.
 */
export function resolveEffectiveToolCatalog(
  input: ResolveEffectiveToolCatalogInput,
): EffectiveToolEntry[] {
  const { integration, policy, snapshots } = input;
  const declared = resolveIntegrationToolCatalog({ integration });
  const open = allowsUndeclaredTools(integration);
  const blocked = new Set(policy?.blocks ?? []);
  const blockedByOrganization = new Set(policy?.organizationBlocks ?? []);

  // Bounded exactly as the spawn spec and `tools/call` read them, so the verdict is theirs.
  const approvals = new Map(
    [...(policy ? approvedFingerprintsByTool(policy) : [])].map(([name, fingerprints]) => [
      name,
      new Set(fingerprints),
    ]),
  );
  const organizationApproved = new Set(
    (policy?.organizationApprovals ?? []).map((a) => a.tool_name),
  );

  const listings = new Map<string, ToolSnapshotView["tools"][number][]>();
  for (const snapshot of snapshots) {
    for (const tool of snapshot.tools) {
      const list = listings.get(tool.name) ?? [];
      list.push(tool);
      listings.set(tool.name, list);
    }
  }
  // Absence proves nothing once a listing was cut short, or when nothing was ever listed.
  const absenceIsMissing = snapshots.length > 0 && !snapshots.some((s) => s.truncated);

  const judge = (
    entry: IntegrationToolCatalogEntry,
    origin: EffectiveToolOrigin,
  ): EffectiveToolEntry => {
    const listed = listings.get(entry.name);
    let status: EffectiveToolStatus;
    let modified = false;
    const level = approvals.has(entry.name)
      ? {
          approval_level: organizationApproved.has(entry.name)
            ? ("organization" as const)
            : ("space" as const),
        }
      : {};
    if (!listed) {
      status = absenceIsMissing ? "missing" : "available";
    } else {
      const approved = approvals.get(entry.name);
      if (approved) {
        modified = listed.some((l) => !approved.has(l.fingerprint));
        status = listed.some((l) => approved.has(l.fingerprint)) ? "available" : "pending";
      } else {
        modified = origin === "declared" && listed.some((l) => l.changed_at !== null);
        status = origin === "declared" || open ? "available" : "pending";
      }
    }
    if (!blocked.has(entry.name)) return { ...entry, status, origin, modified, ...level };
    const block_level = blockedByOrganization.has(entry.name) ? "organization" : "space";
    return { ...entry, status: "blocked", origin, modified, ...level, block_level };
  };

  // Hidden tools are not approvable: the server may list them, the space never sees them.
  const undeclared = undeclaredToolNames(
    integration,
    new Set([...listings.keys(), ...approvals.keys()]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return [
    ...declared.map((entry) => judge(entry, "declared")),
    ...undeclared.map((name) =>
      judge(
        { name, ...listedDescription(listings.get(name)) },
        approvals.has(name) ? "approved" : "listed",
      ),
    ),
  ];
}

/** An undeclared tool's description is the server's: the first listing that carries one. */
function listedDescription(listed: readonly ToolSnapshotView["tools"][number][] | undefined): {
  description?: string;
} {
  for (const tool of listed ?? []) {
    const description = tool.definition?.description;
    if (typeof description === "string" && description.trim() !== "") return { description };
  }
  return {};
}

export async function loadEffectiveToolCatalog(input: {
  orgId: string;
  /** `null`: no space context, nothing approved or blocked. */
  spaceId: string | null;
  packageId: string;
  manifest: IntegrationManifest;
  connectionIds: readonly (string | null)[];
}): Promise<{ catalog: EffectiveToolEntry[]; snapshots: ToolSnapshot[] }> {
  const [policy, snapshots] = await Promise.all([
    input.spaceId === null
      ? null
      : loadToolSpacePolicy(
          { orgId: input.orgId, spaceId: input.spaceId },
          input.packageId,
          input.manifest,
        ),
    readToolSnapshots(input),
  ]);
  const catalog = resolveEffectiveToolCatalog({ integration: input.manifest, policy, snapshots });
  return { catalog, snapshots };
}

/**
 * The approved tools split by whether their approval still stands: `moved` are listed only at
 * definitions nobody approved; a tool no listing shows keeps its approval.
 */
export async function approvedToolStanding(input: {
  orgId: string;
  packageId: string;
  manifest: IntegrationManifest;
  policy: ToolSpacePolicy;
}): Promise<{ standing: Set<string>; moved: Set<string> }> {
  const approved = allApprovedToolNames(input.policy);
  if (approved.size === 0) return { standing: approved, moved: new Set() };
  const snapshots = await readToolSnapshots({
    orgId: input.orgId,
    packageId: input.packageId,
  });
  const catalog = resolveEffectiveToolCatalog({
    integration: input.manifest,
    policy: input.policy,
    snapshots,
  });
  const pending = new Set(catalog.filter((e) => e.status === "pending").map((e) => e.name));
  const moved = new Set([...approved].filter((name) => pending.has(name)));
  return { standing: new Set([...approved].filter((name) => !moved.has(name))), moved };
}
