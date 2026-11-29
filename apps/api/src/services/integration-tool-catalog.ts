// SPDX-License-Identifier: Apache-2.0

/**
 * The tool catalog an integration really offers in a space: the manifest's declared tools, the
 * undeclared ones its server listed (the stored snapshots), judged against the approvals and blocks
 * holding there (the space's and the organization's). Every reader of "which tools may be used" goes through here.
 */

import { and, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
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
import {
  type ToolSnapshot,
  readPackageToolSnapshots,
  readToolSnapshots,
} from "./integration-tool-snapshot-reads.ts";

/** Where a policy row applies: one space, or (`spaceId` null) every space of the organization. */
export interface ToolPolicyLevel {
  orgId: string;
  spaceId: string | null;
}

/** A policy row's level on the wire. */
export type ToolPolicyLevelName = "space" | "organization";

const levelName = (spaceId: string | null): ToolPolicyLevelName =>
  spaceId === null ? "organization" : "space";

/** The rows set at exactly `spaceId`'s level: that space's, or the organization's (`null`). */
export const atLevel = (column: PgColumn, spaceId: string | null): SQL =>
  spaceId === null ? isNull(column) : eq(column, spaceId);

/**
 * The rows that hold at a level: a space's own and the organization's, which hold in every space;
 * the organization's alone at the organization level.
 */
export const holdingAt = (column: PgColumn, spaceId: string | null): SQL =>
  spaceId === null ? isNull(column) : or(eq(column, spaceId), isNull(column))!;

/**
 * The approvals that count among `rows` (an organization's and its spaces'): when the organization
 * approved a tool, only its approvals count for that tool, in every space; a space's approval of it
 * counts for nothing. The one place that rule lives: every reader of the policy goes through it.
 */
function countingApprovals<T extends { spaceId: string | null; tool_name: string }>(
  rows: readonly T[],
): T[] {
  const governed = new Set(rows.filter((r) => r.spaceId === null).map((r) => r.tool_name));
  return rows.filter((r) => r.spaceId === null || !governed.has(r.tool_name));
}

/** The decisions holding at one level on one integration, as stored: approvals newest first. */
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
 * The names and fingerprints holding in every space of `spaceIds` on `packageId`, unjudged
 * (approvals newest first): each space's own rows plus the organization's, approvals as
 * {@link countingApprovals} keeps them. The lean read of every enforcement path, which never needs
 * a definition.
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
  const inSpaces = (column: PgColumn) => or(inArray(column, [...spaceIds]), isNull(column));
  const [approvals, blocks] = await Promise.all([
    db
      .select({
        spaceId: integrationToolApprovals.spaceId,
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          eq(integrationToolApprovals.orgId, orgId),
          inSpaces(integrationToolApprovals.spaceId),
          eq(integrationToolApprovals.packageId, packageId),
        ),
      )
      .orderBy(desc(integrationToolApprovals.approvedAt)),
    db
      .select({
        spaceId: integrationToolBlocks.spaceId,
        tool_name: integrationToolBlocks.toolName,
      })
      .from(integrationToolBlocks)
      .where(
        and(
          eq(integrationToolBlocks.orgId, orgId),
          inSpaces(integrationToolBlocks.spaceId),
          eq(integrationToolBlocks.packageId, packageId),
        ),
      ),
  ]);
  // An organization row holds in every space.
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

/**
 * The rows holding at a level, definitions, authors and levels included: what the review surface
 * shows. A space reads its own and the organization's (less its approvals of a tool the
 * organization approved, which count for nothing); the organization reads its own.
 */
export async function readToolPolicyRows(
  level: ToolPolicyLevel,
  packageId: string,
): Promise<ToolPolicyRows> {
  const [approvals, blocks] = await Promise.all([
    db
      .select({
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
        approved_at: integrationToolApprovals.approvedAt,
        definition: integrationToolApprovals.definition,
        approved_by: integrationToolApprovals.approvedBy,
        spaceId: integrationToolApprovals.spaceId,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          eq(integrationToolApprovals.orgId, level.orgId),
          holdingAt(integrationToolApprovals.spaceId, level.spaceId),
          eq(integrationToolApprovals.packageId, packageId),
        ),
      )
      .orderBy(desc(integrationToolApprovals.approvedAt)),
    db
      .select({
        tool_name: integrationToolBlocks.toolName,
        blocked_by: integrationToolBlocks.blockedBy,
        blocked_at: integrationToolBlocks.blockedAt,
        spaceId: integrationToolBlocks.spaceId,
      })
      .from(integrationToolBlocks)
      .where(
        and(
          eq(integrationToolBlocks.orgId, level.orgId),
          holdingAt(integrationToolBlocks.spaceId, level.spaceId),
          eq(integrationToolBlocks.packageId, packageId),
        ),
      ),
  ]);
  return {
    approvals: countingApprovals(approvals).map(({ spaceId, ...row }) => ({
      ...row,
      level: levelName(spaceId),
    })),
    blocks: blocks.map(({ spaceId, ...row }) => ({ ...row, level: levelName(spaceId) })),
  };
}

/**
 * Judges a stored policy for every reader: an approval of a tool the manifest hides stands for
 * nothing (the manifest wins, even over an approval recorded before it changed).
 */
export function judgeToolSpacePolicy(
  raw: ToolSpacePolicy,
  manifest: IntegrationManifest,
): ToolSpacePolicy {
  const hidden = hiddenToolNames(manifest);
  return { ...raw, approvals: raw.approvals.filter((a) => !hidden.has(a.tool_name)) };
}

/**
 * The judged policy of every space in `spaceIds` on `packageId`, the organization's decisions
 * included: one query for approvals, one for blocks.
 */
export async function loadToolSpacePoliciesForSpaces(
  orgId: string,
  spaceIds: readonly string[],
  packageId: string,
  manifest: IntegrationManifest,
): Promise<Map<string, ToolSpacePolicy>> {
  const raw = await readRawToolPolicyForSpaces(orgId, spaceIds, packageId);
  return new Map([...raw].map(([id, policy]) => [id, judgeToolSpacePolicy(policy, manifest)]));
}

/**
 * What holds in the space among `packageId`'s tools, judged against the manifest: its own
 * approvals and blocks and the organization's.
 */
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
 * What the space's blocks take away from one `api_call` config, whichever door the call comes
 * through: blocking the call removes its upload too (an upload dispatches through its call);
 * blocking the upload alone leaves the call. The one rule the spawn spec and the credential proxy share.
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
 * Tool name → the fingerprints approved for it, most recently approved first, at most
 * `MAX_APPROVED_FINGERPRINTS_PER_TOOL` of them: what a spawn spec carries, so a concurrent
 * approval past the limit can never produce a spec the sidecar refuses.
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

/** The tool names the manifest declares. */
export const declaredToolNames = (manifest: IntegrationManifest): string[] =>
  resolveIntegrationToolCatalog({ integration: manifest }).map((e) => e.name);

/** A remote server whose undeclared tools need an approval to run at all. */
export const isClosedRemoteCatalog = (manifest: IntegrationManifest): boolean =>
  manifest.source?.kind === "remote" && !allowsUndeclaredTools(manifest);

/**
 * The tool names an agent's selection names on `manifest`. A wildcard on a closed remote catalog
 * is not "every tool the server lists": it is what the manifest declares plus what the space
 * approved (bounded like the fingerprints map the sidecar validates), less the platform's own
 * tools. A wildcard elsewhere names none (the surface is not enumerated), else the explicit list.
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

/** A catalog entry with what the space policy and the live server listings say about it. */
export interface EffectiveToolEntry extends IntegrationToolCatalogEntry {
  status: EffectiveToolStatus;
  origin: EffectiveToolOrigin;
  /**
   * A tool holding an approval: a listed fingerprint is not approved. A declared tool holding none:
   * a listing carries a definition that changed since first seen (a signal only).
   */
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
  /** The subset of `approvals` the organization set. */
  organizationApprovals: readonly { tool_name: string; fingerprint: string }[];
  /** Every tool blocked in the space, whichever level blocked it. */
  blocks: readonly string[];
  /** The subset of `blocks` the organization set: a space cannot lift them. */
  organizationBlocks: readonly string[];
}

/** One stored listing of the server (one per connection). */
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
 * The catalog an agent can actually use in a space: the manifest's declared tools, plus the
 * undeclared ones the server lists, judged against the space's approvals and blocks. One rule: a
 * listed tool holding an approval is available only at an approved definition; one holding none is
 * available when declared or on an open catalog, pending otherwise.
 * Declared tools first in catalog order, the rest by name.
 */
export function resolveEffectiveToolCatalog(
  input: ResolveEffectiveToolCatalogInput,
): EffectiveToolEntry[] {
  const { integration, policy, snapshots } = input;
  const declared = resolveIntegrationToolCatalog({ integration });
  const declaredNames = new Set(declared.map((e) => e.name));
  // Hidden tools are neither declared nor approvable: the server may list them, the space never sees them.
  const hidden = hiddenToolNames(integration);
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

  const undeclared = [...new Set([...listings.keys(), ...approvals.keys()])]
    .filter((name) => !declaredNames.has(name) && !hidden.has(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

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

/** The effective catalog, with the snapshots it was judged against. */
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
 * The approved tools split by whether their approval still stands: `moved` are those the stored
 * listings show only at definitions the space did not approve (the catalog's `pending`), `standing`
 * the rest. What an agent may name and an export reports, so neither counts an approval the server
 * moved past. A tool no listing shows keeps its approval: absence of evidence is not a changed
 * definition.
 */
export async function approvedToolStanding(input: {
  orgId: string;
  packageId: string;
  manifest: IntegrationManifest;
  policy: ToolSpacePolicy;
}): Promise<{ standing: Set<string>; moved: Set<string> }> {
  const approved = allApprovedToolNames(input.policy);
  if (approved.size === 0) return { standing: approved, moved: new Set() };
  const snapshots = await readPackageToolSnapshots(input);
  const catalog = resolveEffectiveToolCatalog({
    integration: input.manifest,
    policy: input.policy,
    snapshots,
  });
  const pending = new Set(catalog.filter((e) => e.status === "pending").map((e) => e.name));
  const moved = new Set([...approved].filter((name) => pending.has(name)));
  return { standing: new Set([...approved].filter((name) => !moved.has(name))), moved };
}
