// SPDX-License-Identifier: Apache-2.0

/** Fixtures shared by the tests of the tool policy: a tool descriptor and approval and block rows. */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { toolDefinitionFingerprint } from "@appstrate/mcp-transport";
import { integrationToolApprovals, integrationToolBlocks } from "@appstrate/db/schema";
import { recordToolSnapshot } from "../../src/services/integration-tool-snapshots.ts";
import { db } from "./db.ts";

/** An MCP tool descriptor with no parameters; the description defaults to one derived from the name. */
export const tool = (name: string, description = `Tool ${name}`): Tool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});

/** The fingerprint the platform computes for {@link tool}`(name, description)`. */
export const toolFingerprint = (name: string, description?: string): string =>
  toolDefinitionFingerprint(tool(name, description));

/** Where a block lives: a space of an organization, or (`spaceId` null) the organization, on one integration. */
export interface ToolPolicyTarget {
  orgId: string;
  spaceId: string | null;
  packageId: string;
}

/** The policy target of `packageId` in a space of the test organization (its default space unless named). */
export const policyTarget = (
  ctx: { orgId: string; defaultSpaceId: string },
  packageId: string,
  spaceId: string = ctx.defaultSpaceId,
): ToolPolicyTarget => ({ orgId: ctx.orgId, spaceId, packageId });

/** The organization-level policy target of `packageId` in the test organization. */
export const orgPolicyTarget = (ctx: { orgId: string }, packageId: string): ToolPolicyTarget => ({
  orgId: ctx.orgId,
  spaceId: null,
  packageId,
});

/** Record what a server listed for an integration: org-wide unless a connection is named, complete unless `truncated`. */
export const snapshotTools = (
  target: { orgId: string; packageId: string },
  tools: readonly Tool[],
  opts: { connectionId?: string; truncated?: boolean } = {},
) =>
  recordToolSnapshot({
    orgId: target.orgId,
    packageId: target.packageId,
    connectionId: opts.connectionId ?? null,
    tools,
    truncated: opts.truncated ?? false,
  });

/** A listing too large for every definition to be kept: the tail of it lists a name and a fingerprint only. */
export const oversizedListing = (): Tool[] =>
  Array.from({ length: 400 }, (_, i) => tool(`t${i}`, "x".repeat(2000)));

export interface ApprovalRow {
  toolName: string;
  fingerprint: string;
  approvedAt?: Date;
  /** A person's approval; absent, an automatic one (`approved_by` NULL). */
  approvedBy?: string;
}

/** `count` approvals of `toolName` for definitions no server lists, dated a second apart from `datedFrom` when given. */
export const fillerApprovals = (
  toolName: string,
  count: number,
  opts: { datedFrom?: Date } = {},
): ApprovalRow[] =>
  Array.from({ length: count }, (_, i) => ({
    toolName,
    fingerprint: fillerFingerprint(i),
    ...(opts.datedFrom ? { approvedAt: new Date(opts.datedFrom.getTime() + i * 1000) } : {}),
  }));

/** The fingerprint of the `i`-th {@link fillerApprovals} row. */
export const fillerFingerprint = (i: number): string => i.toString(16).padStart(64, "0");

/** Insert the organization's approval rows straight into the table, bypassing the approval route; one already there is kept. */
export const insertToolApprovals = (
  target: { orgId: string; packageId: string },
  rows: readonly ApprovalRow[],
) =>
  db
    .insert(integrationToolApprovals)
    .values(
      rows.map((row) => ({
        orgId: target.orgId,
        packageId: target.packageId,
        toolName: row.toolName,
        fingerprint: row.fingerprint,
        definition: {},
        approvedBy: row.approvedBy ?? null,
        ...(row.approvedAt ? { approvedAt: row.approvedAt } : {}),
      })),
    )
    // A declared tool's first listed definition may already be pinned by the listing itself.
    .onConflictDoNothing();

/** Insert block rows straight into the table, bypassing the policy route. */
export const insertToolBlocks = (target: ToolPolicyTarget, toolNames: readonly string[]) =>
  db.insert(integrationToolBlocks).values(
    toolNames.map((toolName) => ({
      spaceId: target.spaceId,
      orgId: target.orgId,
      packageId: target.packageId,
      toolName,
    })),
  );
