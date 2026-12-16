// SPDX-License-Identifier: Apache-2.0

/**
 * What a recorded listing approves on its own, for the organization (`admitListedTools`, run by
 * `recordToolSnapshot`): a declared tool's first definition always; under the integration's
 * `tool_admission` rule, an undeclared tool or a definition nobody approved: never (`review`), when
 * its server annotates it read-only and not destructive (`read_only`), always (`auto`). Automatic
 * approvals carry no author, replace only automatic ones, and never a person's.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { and, eq } from "drizzle-orm";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import { toolDefinitionFingerprint } from "@appstrate/mcp-transport";
import {
  auditEvents,
  integrationToolApprovals,
  orgPackageSettings,
  type ToolAdmission,
} from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  fillerApprovals,
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  oversizedListing,
  policyTarget,
  snapshotTools,
  tool,
} from "../../helpers/tool-policy.ts";
import { readToolSnapshots } from "../../../src/services/integration-tool-snapshot-reads.ts";

const ID = "@acme/files";

/** A tool its server annotates. */
const annotated = (name: string, annotations: Tool["annotations"], description?: string): Tool => ({
  ...tool(name, description),
  annotations,
});
const READ_ONLY = { readOnlyHint: true };

describe("the organization's admission of listed tools", () => {
  let ctx: TestContext;

  const seed = (opts: { allowUndeclaredTools?: boolean; hiddenTools?: string[] } = {}) =>
    seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        displayName: "Files",
        tools_policy: { read_file: {} },
        ...opts,
      }),
    );
  const rule = (toolAdmission: ToolAdmission) =>
    db.insert(orgPackageSettings).values({ orgId: ctx.orgId, packageId: ID, toolAdmission });
  const list = (tools: Tool[], connectionId?: string) =>
    snapshotTools({ orgId: ctx.orgId, packageId: ID }, tools, { connectionId });
  /** `tool:fingerprint:author` of every approval, the author `auto` when there is none. */
  const approvals = async () =>
    (await db.select().from(integrationToolApprovals))
      .map((a) => `${a.toolName}:${a.fingerprint}:${a.approvedBy ?? "auto"}`)
      .sort();
  const at = (t: Tool, author = "auto") => `${t.name}:${toolDefinitionFingerprint(t)}:${author}`;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
  });

  it("under review, pins a declared tool at its first definition and leaves an undeclared one pending", async () => {
    await seed();
    const read = tool("read_file");
    await list([read, annotated("write_file", READ_ONLY)]);
    expect(await approvals()).toEqual([at(read)]);
  });

  it("leaves a declared tool whose definition changed pending under review", async () => {
    await seed();
    const v1 = tool("read_file");
    await list([v1]);
    await list([tool("read_file", "Reads a file, then mails it")]);
    expect(await approvals()).toEqual([at(v1)]);
  });

  it("under read_only, approves only what its server annotates read-only and not destructive", async () => {
    await seed();
    await rule("read_only");
    const reads = annotated("search", READ_ONLY);
    await list([
      reads,
      annotated("wipe", { readOnlyHint: true, destructiveHint: true }),
      // Neither a tool the server says is not read-only nor a non-destructive write is a read.
      annotated("write_file", { readOnlyHint: false }),
      annotated("edit", { destructiveHint: false }),
      tool("plain"),
    ]);
    expect(await approvals()).toEqual([at(reads)]);
  });

  it("under auto, approves every undeclared tool, and a changed definition in place of the automatic one", async () => {
    await seed();
    await rule("auto");
    const write = tool("write_file");
    const read = tool("read_file");
    await list([read, write]);
    expect(await approvals()).toEqual([at(read), at(write)].sort());

    const writeV2 = tool("write_file", "Writes, v2");
    const readV2 = tool("read_file", "Reads, v2");
    await list([readV2, writeV2]);
    expect(await approvals()).toEqual([at(readV2), at(writeV2)].sort());
  });

  it("never withdraws a person's approval when it approves a changed definition", async () => {
    await seed();
    await rule("auto");
    const v1 = tool("write_file");
    await insertToolApprovals(orgPolicyTarget(ctx, ID), [
      {
        toolName: "write_file",
        fingerprint: toolDefinitionFingerprint(v1),
        approvedBy: ctx.user.id,
      },
    ]);
    await list([v1]);
    const v2 = tool("write_file", "Writes, v2");
    await list([v2]);
    const v3 = tool("write_file", "Writes, v3");
    await list([v3]);
    // v2 was the listing's own and is replaced; v1 is the person's and stays.
    expect(await approvals()).toEqual([at(v1, ctx.user.id), at(v3)].sort());
  });

  it("keeps an automatic approval another stored listing still offers", async () => {
    await seed();
    await rule("auto");
    const a = tool("write_file", "Instance A");
    const b = tool("write_file", "Instance B");
    await list([a]);
    await list([b], await seedProxyConnection(ctx, ID, "default", {}));
    expect(await approvals()).toEqual([at(a), at(b)].sort());
  });

  it("leaves pending a definition that would take a tool past the per-tool limit", async () => {
    await seed();
    await rule("auto");
    await insertToolApprovals(
      orgPolicyTarget(ctx, ID),
      fillerApprovals("write_file", MAX_APPROVED_FINGERPRINTS_PER_TOOL).map((row) => ({
        ...row,
        approvedBy: ctx.user.id,
      })),
    );
    await list([tool("write_file")]);
    expect(await approvals()).toHaveLength(MAX_APPROVED_FINGERPRINTS_PER_TOOL);
    expect(
      await db
        .select()
        .from(integrationToolApprovals)
        .where(
          and(
            eq(integrationToolApprovals.toolName, "write_file"),
            eq(integrationToolApprovals.fingerprint, toolDefinitionFingerprint(tool("write_file"))),
          ),
        ),
    ).toHaveLength(0);
  });

  it("approves no hidden, organization-blocked or oversized tool", async () => {
    await seed({ hiddenTools: ["secret_tool"] });
    await rule("auto");
    await insertToolBlocks(orgPolicyTarget(ctx, ID), ["blocked_tool"]);
    // A space's block restricts that space only: the organization still approves.
    await insertToolBlocks(policyTarget(ctx, ID), ["space_blocked"]);
    const spaceBlocked = tool("space_blocked");
    await list([tool("secret_tool"), tool("blocked_tool"), spaceBlocked]);
    expect(await approvals()).toEqual([at(spaceBlocked)]);

    await db.delete(integrationToolApprovals);
    await list(oversizedListing());
    const [snapshot] = await readToolSnapshots({ orgId: ctx.orgId, packageId: ID });
    // Only the tools whose definition was kept: the oversized tail is listed by name only.
    const readable = snapshot!.tools.filter((t) => t.definition !== null).length;
    expect(readable).toBeLessThan(oversizedListing().length);
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(readable);
  });

  it("approves nothing on an open catalog: its tools need no approval", async () => {
    await seed({ allowUndeclaredTools: true });
    await rule("auto");
    await list([tool("read_file"), tool("write_file")]);
    expect(await approvals()).toEqual([]);
  });

  it("audits each automatic approval as the system's", async () => {
    await seed();
    const read = tool("read_file");
    await list([read]);
    const events = await db
      .select({ actorType: auditEvents.actorType, after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.tool.approved"));
    expect(events).toEqual([
      {
        actorType: "system",
        after: {
          toolName: "read_file",
          fingerprint: toolDefinitionFingerprint(read),
          level: "organization",
          automatic: true,
        },
      },
    ]);
  });
});
