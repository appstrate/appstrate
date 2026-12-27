// SPDX-License-Identifier: Apache-2.0

/**
 * The tool catalog an integration really offers in a space, judged against the organization's
 * approvals and the blocks holding there. Every reader of "which tools may be used" goes through
 * here.
 */

import { and, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { PgColumn, SelectedFields } from "drizzle-orm/pg-core";
import { isToolsWildcard } from "@appstrate/core/dependencies";
import {
  allowsUndeclaredTools,
  hiddenToolNames,
  isAppstrateToolName,
  isRuntimeBoundIntegration,
  resolveIntegrationToolCatalog,
  type IntegrationManifest,
  type IntegrationToolCatalogEntry,
} from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolBlocks,
  type ToolAdmission,
  type ToolDefinition,
} from "@appstrate/db/schema";
import { ApiError } from "../lib/errors.ts";
import { syntheticToolNames } from "./integration-manifest-helpers.ts";
import {
  readToolSnapshots,
  readToolSnapshotsOf,
  type ToolSnapshot,
} from "./integration-tool-snapshot-reads.ts";

/** Where a block applies, and what a read judges for: one space, or (`spaceId` null) the organization. */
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

/** The blocks holding at `level` on `packageIds`: the space's own and the organization's. */
const blocksHolding = ({ orgId, spaceId }: ToolPolicyLevel, packageIds: readonly string[]) =>
  and(
    eq(integrationToolBlocks.orgId, orgId),
    spaceId === null
      ? isNull(integrationToolBlocks.spaceId)
      : or(eq(integrationToolBlocks.spaceId, spaceId), isNull(integrationToolBlocks.spaceId)),
    inArray(integrationToolBlocks.packageId, [...packageIds]),
  );

/** The organization's approvals (newest first) of `packageIds`, and the blocks holding at `level`. */
export function toolPolicyQueries(
  executor: Pick<typeof db, "select">,
  level: ToolPolicyLevel,
  packageIds: readonly string[],
) {
  const { orgId } = level;
  return {
    approvals: <T extends SelectedFields>(fields: T) =>
      executor
        .select(fields)
        .from(integrationToolApprovals)
        .where(
          and(
            eq(integrationToolApprovals.orgId, orgId),
            inArray(integrationToolApprovals.packageId, [...packageIds]),
          ),
        )
        .$dynamic()
        .orderBy(desc(integrationToolApprovals.approvedAt)),
    blocks: <T extends SelectedFields>(fields: T) =>
      executor.select(fields).from(integrationToolBlocks).where(blocksHolding(level, packageIds)),
  };
}

/** Per integration of `packageIds`, the names of its tools blocked at `level`, in one query. */
export async function loadBlockedTools(
  level: ToolPolicyLevel,
  packageIds: readonly string[],
): Promise<Map<string, string[]>> {
  const byPackage = new Map<string, string[]>(packageIds.map((id) => [id, []]));
  if (packageIds.length === 0) return byPackage;
  const rows = await db
    .select({
      packageId: integrationToolBlocks.packageId,
      toolName: integrationToolBlocks.toolName,
    })
    .from(integrationToolBlocks)
    .where(blocksHolding(level, packageIds));
  for (const { packageId, toolName } of rows) byPackage.get(packageId)!.push(toolName);
  return byPackage;
}

export interface ToolPolicyRows {
  approvals: {
    tool_name: string;
    fingerprint: string;
    approved_at: Date;
    definition: ToolDefinition;
    approved_by: string | null;
  }[];
  blocks: {
    tool_name: string;
    blocked_by: string | null;
    blocked_at: Date;
    level: ToolPolicyLevelName;
  }[];
}

/** The rows holding at a level, definitions and authors included: what the review surface shows. */
export async function readToolPolicyRows(
  level: ToolPolicyLevel,
  packageId: string,
): Promise<ToolPolicyRows> {
  const query = toolPolicyQueries(db, level, [packageId]);
  const [approvals, blocks] = await Promise.all([
    query.approvals({
      tool_name: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
      approved_at: integrationToolApprovals.approvedAt,
      definition: integrationToolApprovals.definition,
      approved_by: integrationToolApprovals.approvedBy,
    }),
    query.blocks({
      tool_name: integrationToolBlocks.toolName,
      blocked_by: integrationToolBlocks.blockedBy,
      blocked_at: integrationToolBlocks.blockedAt,
      spaceId: integrationToolBlocks.spaceId,
    }),
  ]);
  return {
    approvals,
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

/** The judged policy the rows read at a level make. */
export const policyOfRows = (
  {
    approvals,
    blocks,
  }: Pick<ToolPolicyRows, "approvals"> & {
    blocks: readonly Pick<ToolPolicyRows["blocks"][number], "tool_name" | "level">[];
  },
  manifest: IntegrationManifest,
): ToolSpacePolicy =>
  judgeToolSpacePolicy(
    {
      approvals,
      blocks: [...new Set(blocks.map((b) => b.tool_name))],
      organizationBlocks: blocks.filter((b) => b.level === "organization").map((b) => b.tool_name),
    },
    manifest,
  );

/**
 * The judged policy holding at a level on each of `manifests`, read lean: the enforcement paths
 * never need a definition.
 */
async function loadToolPolicies(
  level: ToolPolicyLevel,
  manifests: ReadonlyMap<string, IntegrationManifest>,
): Promise<Map<string, ToolSpacePolicy>> {
  const query = toolPolicyQueries(db, level, [...manifests.keys()]);
  const [approvals, blocks] = await Promise.all([
    query.approvals({
      packageId: integrationToolApprovals.packageId,
      tool_name: integrationToolApprovals.toolName,
      fingerprint: integrationToolApprovals.fingerprint,
    }),
    query.blocks({
      packageId: integrationToolBlocks.packageId,
      tool_name: integrationToolBlocks.toolName,
      spaceId: integrationToolBlocks.spaceId,
    }),
  ]);
  const approvalsOf = Map.groupBy(approvals, (row) => row.packageId);
  const blocksOf = Map.groupBy(
    blocks.map(({ spaceId, ...row }) => ({ ...row, level: levelName(spaceId) })),
    (row) => row.packageId,
  );
  return new Map(
    [...manifests].map(([id, manifest]) => [
      id,
      policyOfRows(
        { approvals: approvalsOf.get(id) ?? [], blocks: blocksOf.get(id) ?? [] },
        manifest,
      ),
    ]),
  );
}

/** {@link loadToolPolicies} of one integration. */
export const loadToolPolicy = async (
  level: ToolPolicyLevel,
  packageId: string,
  manifest: IntegrationManifest,
): Promise<ToolSpacePolicy> =>
  (await loadToolPolicies(level, new Map([[packageId, manifest]]))).get(packageId)!;

/**
 * The refusal of a tool `policy` blocks, whichever door the call came through: it names the level
 * that blocked it (the organization when both did), the one that can lift the block.
 */
export function toolBlockedInSpace(
  integrationId: string,
  toolName: string,
  policy: Pick<ToolSpacePolicy, "organizationBlocks">,
): ApiError {
  const by = policy.organizationBlocks.includes(toolName) ? "the organization" : "this space";
  return new ApiError({
    status: 403,
    code: "tool_blocked_in_space",
    title: "Tool Blocked In This Space",
    detail: `Tool '${toolName}' of integration '${integrationId}' is blocked by ${by}.`,
  });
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
 * Tool name → its approved fingerprints, newest first, at most
 * {@link MAX_APPROVED_FINGERPRINTS_PER_TOOL}: concurrent approvals may store more.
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

/** The tools the organization approved a definition of, blocked or not. */
export function allApprovedToolNames(policy: ToolSpacePolicy): Set<string> {
  return new Set(policy.approvals.map((a) => a.tool_name));
}

/** The tools the organization approved a definition of that the space does not block. */
export function unblockedApprovedToolNames(policy: ToolSpacePolicy): Set<string> {
  const blocked = new Set(policy.blocks);
  return new Set([...allApprovedToolNames(policy)].filter((name) => !blocked.has(name)));
}

export const declaredToolNames = (manifest: IntegrationManifest): string[] =>
  resolveIntegrationToolCatalog({ integration: manifest }).map((e) => e.name);

/** The names among `names` that `manifest` neither declares nor hides: the ones only an approval makes usable. */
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
 * Those of `snapshots` the tools of `manifest` are judged and reviewed on: a remote server's. A
 * local one's serves messages alone (`openRunToolSources`).
 */
export const judgedSnapshots = <T>(
  manifest: IntegrationManifest,
  snapshots: readonly T[],
): readonly T[] => (manifest.source?.kind === "remote" ? snapshots : []);

/**
 * The tool names an agent's selection names. A wildcard on a closed remote catalog names what the
 * manifest declares plus what the organization approved and the space does not block, less the
 * platform's own tools; elsewhere none. Those that act in Appstrate, and the one that asks the
 * person, are only ever named one by one.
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
  const byNameAlone = isRuntimeBoundIntegration(manifest)
    ? (name: string) => isAppstrateToolName(name) || name === ASK_USER_TOOL_NAME
    : () => false;
  return [...declared, ...approved.slice(0, OBSERVED_TOOLS_MAX_COUNT)].filter(
    (name) => !platformTools.has(name) && !byNameAlone(name),
  );
}

/** One tool at one definition: what an approval and a listing are keyed by. */
export const toolKey = ({ name, fingerprint }: { name: string; fingerprint: string }) =>
  `${name}\u0000${fingerprint}`;

export interface ListedDefinition {
  name: string;
  fingerprint: string;
  /** Null past the snapshot's size cap: a definition nobody can review is never approved. */
  definition: ToolDefinition | null;
}

/**
 * What `rule` and the organization's decisions approve on their own of the listed `tools`, and the
 * approvals those replace. On a closed catalog only: a declared tool's first definition, whatever
 * the rule, and under `auto` every other one. A changed tool's automatic approvals go, save those
 * `listedKeys` still lists (two instances behind a templated URL); one that would exceed
 * {@link MAX_APPROVED_FINGERPRINTS_PER_TOOL} is not approved.
 */
export function planToolAdmission<
  A extends { tool_name: string; fingerprint: string; approved_by: string | null },
>(input: {
  rule: ToolAdmission;
  manifest: IntegrationManifest;
  /** The organization's approvals. */
  approvals: readonly A[];
  organizationBlocks: readonly string[];
  tools: readonly ListedDefinition[];
  /** {@link toolKey} of every definition the organization's snapshots list. */
  listedKeys: ReadonlySet<string>;
}): { approve: (ListedDefinition & { definition: ToolDefinition })[]; stale: A[] } {
  const { rule, manifest, tools, listedKeys } = input;
  const approve: (ListedDefinition & { definition: ToolDefinition })[] = [];
  const stale: A[] = [];
  if (!isClosedRemoteCatalog(manifest)) return { approve, stale };
  const withheld = new Set([...hiddenToolNames(manifest), ...input.organizationBlocks]);
  const declared = new Set(declaredToolNames(manifest));
  for (const { definition, ...tool } of tools) {
    if (definition === null || withheld.has(tool.name)) continue;
    const held = input.approvals.filter((a) => a.tool_name === tool.name);
    if (held.some((a) => a.fingerprint === tool.fingerprint)) continue;
    if (rule !== "auto" && (held.length > 0 || !declared.has(tool.name))) continue;
    const replaced = held.filter(
      (a) =>
        a.approved_by === null &&
        !listedKeys.has(toolKey({ name: a.tool_name, fingerprint: a.fingerprint })),
    );
    if (held.length - replaced.length >= MAX_APPROVED_FINGERPRINTS_PER_TOOL) continue;
    stale.push(...replaced);
    approve.push({ ...tool, definition });
  }
  return { approve, stale };
}

type EffectiveToolStatus = "available" | "missing" | "pending" | "blocked";
/** `declared`: in the manifest's catalog; `approved`: undeclared, approved by the organization; `listed`: only the server lists it. */
type EffectiveToolOrigin = "declared" | "approved" | "listed";

export interface EffectiveToolEntry extends IntegrationToolCatalogEntry {
  status: EffectiveToolStatus;
  /**
   * What the organization's decisions alone make of it, a space's block aside: `pending` as soon as
   * one listing holds a definition nobody approved, though another still makes it `available`.
   */
  organization_status: EffectiveToolStatus;
  /** What `status` is with every block lifted. */
  unblocked_status: Exclude<EffectiveToolStatus, "blocked">;
  origin: EffectiveToolOrigin;
  /** Holding an approval: a listed fingerprint is not approved. Declared, holding none: a listed definition changed. */
  modified: boolean;
  /** A `blocked` tool: who blocked it (the organization when both levels did). */
  block_level?: ToolPolicyLevelName;
}

/** The decisions holding in a space on one integration's tools (the organization's approvals, its own and the organization's blocks), judged against its manifest. */
export interface ToolSpacePolicy {
  /** The organization's approvals, newest first. */
  approvals: readonly { tool_name: string; fingerprint: string }[];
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
  /** Judged by {@link loadToolPolicy}. */
  policy: ToolSpacePolicy;
  snapshots: readonly ToolSnapshotView[];
}

/**
 * A listed tool holding an approval is available only at an approved definition; one holding none
 * is available when declared or on an open catalog, pending otherwise. Two connections may list a
 * tool at two definitions, and a call through each is judged at its own: one approved is enough to
 * use the tool (`status`), one that is not still waits for the organization
 * (`organization_status`). Declared tools first; a declared tool the manifest does not describe
 * takes the server's description.
 */
export function resolveEffectiveToolCatalog(
  input: ResolveEffectiveToolCatalogInput,
): EffectiveToolEntry[] {
  const { integration, policy } = input;
  const snapshots = judgedSnapshots(integration, input.snapshots);
  const declared = resolveIntegrationToolCatalog({ integration });
  const open = allowsUndeclaredTools(integration);
  const blocked = new Set(policy.blocks);
  const blockedByOrganization = new Set(policy.organizationBlocks);

  // Bounded exactly as the spawn spec and `tools/call` read them, so the verdict is theirs.
  const approvals = new Map(
    [...approvedFingerprintsByTool(policy)].map(([name, fingerprints]) => [
      name,
      new Set(fingerprints),
    ]),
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
    let status: EffectiveToolEntry["unblocked_status"];
    let modified = false;
    /** A listed definition waits for the organization, whatever `status` another listing gives. */
    let waits = false;
    if (!listed) {
      status = absenceIsMissing ? "missing" : "available";
    } else {
      const approved = approvals.get(entry.name);
      if (approved) {
        waits = listed.some((l) => !approved.has(l.fingerprint));
        modified = waits;
        status = listed.some((l) => approved.has(l.fingerprint)) ? "available" : "pending";
      } else {
        modified = origin === "declared" && listed.some((l) => l.changed_at !== null);
        status = origin === "declared" || open ? "available" : "pending";
        waits = status === "pending";
      }
    }
    const byOrganization = blockedByOrganization.has(entry.name);
    const judged = {
      ...entry,
      status,
      organization_status: byOrganization
        ? ("blocked" as const)
        : waits
          ? ("pending" as const)
          : status,
      unblocked_status: status,
      origin,
      modified,
    };
    if (!blocked.has(entry.name)) return judged;
    return {
      ...judged,
      status: "blocked",
      block_level: byOrganization ? "organization" : "space",
    };
  };

  // Hidden tools are not approvable: the server may list them, the space never sees them.
  const undeclared = undeclaredToolNames(
    integration,
    new Set([...listings.keys(), ...approvals.keys()]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return [
    ...declared.map((entry) =>
      judge(
        entry.description ? entry : { ...entry, ...listedDescription(listings.get(entry.name)) },
        "declared",
      ),
    ),
    ...undeclared.map((name) =>
      judge(
        { name, ...listedDescription(listings.get(name)) },
        approvals.has(name) ? "approved" : "listed",
      ),
    ),
  ];
}

/** The server's description of a tool, from the first listing that carries one: an undeclared tool's, or a declared one's the manifest does not describe. */
function listedDescription(listed: readonly ToolSnapshotView["tools"][number][] | undefined): {
  description?: string;
} {
  for (const tool of listed ?? []) {
    const description = tool.definition?.description;
    if (typeof description === "string" && description.trim() !== "") return { description };
  }
  return {};
}

interface StoredToolCatalog {
  catalog: EffectiveToolEntry[];
  policy: ToolSpacePolicy;
  snapshots: readonly ToolSnapshot[];
}

/**
 * The catalog of each of `manifests` in a space, on what is stored alone, in a fixed number of
 * queries. `connectionIds`: whose listings count, as {@link readToolSnapshotsOf} takes them.
 */
export async function loadEffectiveToolCatalogs(
  { orgId, spaceId }: { orgId: string; spaceId: string },
  manifests: ReadonlyMap<string, IntegrationManifest>,
  connectionIds: readonly (string | null)[],
): Promise<Map<string, StoredToolCatalog>> {
  const [policies, stored] = await Promise.all([
    loadToolPolicies({ orgId, spaceId }, manifests),
    readToolSnapshotsOf({ orgId, packageIds: [...manifests.keys()], connectionIds }),
  ]);
  return new Map(
    [...manifests].map(([id, integration]) => {
      const policy = policies.get(id)!;
      const snapshots = judgedSnapshots(integration, stored.get(id) ?? []);
      const catalog = resolveEffectiveToolCatalog({ integration, policy, snapshots });
      return [id, { catalog, policy, snapshots }];
    }),
  );
}

/** {@link loadEffectiveToolCatalogs} of one integration. */
export const loadEffectiveToolCatalog = async (input: {
  orgId: string;
  spaceId: string;
  packageId: string;
  manifest: IntegrationManifest;
  connectionIds: readonly (string | null)[];
}): Promise<StoredToolCatalog> => {
  const { packageId, manifest, connectionIds } = input;
  const manifests = new Map([[packageId, manifest]]);
  return (await loadEffectiveToolCatalogs(input, manifests, connectionIds)).get(packageId)!;
};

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
