// SPDX-License-Identifier: Apache-2.0

/**
 * Constraints of the tool policy tables: the snapshot's one-row-per-target index (NULL connection
 * included), the organization's approvals' per-fingerprint uniqueness, the blocks' per-tool
 * uniqueness (an organization row, NULL space, counting as one level of its own), the composite
 * space/org FK, and the `integration_tools_review` notification kind with its
 * one-unread-per-(recipient, package) index.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { findCause } from "@appstrate/core/error-cause";
import {
  integrationToolSnapshots,
  notifications,
  integrationToolApprovals,
  integrationToolBlocks,
} from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedSpace } from "../../helpers/seed.ts";

/** Resolves to the violated constraint's SQLSTATE and name (both drivers wrap the error). */
async function violation(run: Promise<unknown>): Promise<{ code: string; name: string }> {
  try {
    await run;
  } catch (error) {
    const cause = findCause(error, (c) => typeof c.code === "string" && c.code.startsWith("23"));
    if (cause)
      return {
        code: cause.code as string,
        name: (cause.constraint_name ?? cause.constraint) as string,
      };
    throw error;
  }
  throw new Error("expected a constraint violation");
}

describe("integration tool policy constraints", () => {
  let ctx: TestContext;
  let packageId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    packageId = (await seedAgent({ orgId: ctx.orgId, id: "@testorg/remote", type: "integration" }))
      .id;
  });

  it("keeps one snapshot per (org, package) when the connection is NULL", async () => {
    const row = { orgId: ctx.orgId, packageId, connectionId: null };
    await db.insert(integrationToolSnapshots).values(row);
    expect(await violation(db.insert(integrationToolSnapshots).values(row))).toEqual({
      code: "23505",
      name: "uq_integration_tool_snapshots_target",
    });
  });

  it("allows the organization several fingerprints per tool but not the same one twice", async () => {
    const base = {
      orgId: ctx.orgId,
      packageId,
      toolName: "send",
      definition: { name: "send" },
    };
    await db.insert(integrationToolApprovals).values({ ...base, fingerprint: "a" });
    await db.insert(integrationToolApprovals).values({ ...base, fingerprint: "b" });
    expect(
      await violation(db.insert(integrationToolApprovals).values({ ...base, fingerprint: "a" })),
    ).toEqual({ code: "23505", name: "uq_integration_tool_approvals" });
  });

  it("blocks a tool once per space and package", async () => {
    const row = { spaceId: ctx.defaultSpaceId, orgId: ctx.orgId, packageId, toolName: "send" };
    await db.insert(integrationToolBlocks).values(row);
    expect(await violation(db.insert(integrationToolBlocks).values(row))).toEqual({
      code: "23505",
      name: "uq_integration_tool_blocks",
    });
  });

  it("keeps one organization block per tool, beside the same tool's space block", async () => {
    const block = { orgId: ctx.orgId, packageId, toolName: "send" };
    await db.insert(integrationToolBlocks).values({ ...block, spaceId: ctx.defaultSpaceId });
    await db.insert(integrationToolBlocks).values({ ...block, spaceId: null });
    expect(
      await violation(db.insert(integrationToolBlocks).values({ ...block, spaceId: null })),
    ).toEqual({ code: "23505", name: "uq_integration_tool_blocks" });
  });

  it("refuses an organization row of an organization that does not exist", async () => {
    expect(
      await violation(
        db.insert(integrationToolBlocks).values({
          spaceId: null,
          orgId: crypto.randomUUID(),
          packageId,
          toolName: "send",
        }),
      ),
    ).toEqual({ code: "23503", name: "integration_tool_blocks_org_id_organizations_id_fk" });
  });

  it("refuses a policy row whose space belongs to another organization", async () => {
    const other = await createTestContext({ email: "other@example.com", orgSlug: "other-org" });
    expect(
      await violation(
        db.insert(integrationToolBlocks).values({
          spaceId: other.defaultSpaceId,
          orgId: ctx.orgId,
          packageId,
          toolName: "send",
        }),
      ),
    ).toEqual({ code: "23503", name: "integration_tool_blocks_space_org_fk" });
  });

  describe("integration_tools_review notifications", () => {
    const review = () => ({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      recipientType: "user" as const,
      recipientId: ctx.user.id,
      type: "integration_tools_review" as const,
      payload: { packageId, integration_name: "Remote" },
    });

    it("keeps one unread notice per package, a second package and a second organization having their own", async () => {
      await db.insert(notifications).values(review());
      expect(await violation(db.insert(notifications).values(review()))).toEqual({
        code: "23505",
        name: "uq_notifications_tools_review_unread",
      });
      // Whatever space it is filed in: the notice is the organization's, one per integration.
      const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
      expect(
        await violation(db.insert(notifications).values({ ...review(), spaceId: team.id })),
      ).toEqual({ code: "23505", name: "uq_notifications_tools_review_unread" });
      await db.insert(notifications).values({
        ...review(),
        payload: { packageId: "@testorg/other", integration_name: "Other" },
      });
      const other = await createTestContext({ email: "other@example.com", orgSlug: "other-org" });
      await db
        .insert(notifications)
        .values({ ...review(), orgId: other.orgId, spaceId: other.defaultSpaceId });
    });
  });
});
