// SPDX-License-Identifier: Apache-2.0

/**
 * What a row naming a space holds about it: `run_reads` and `oauth_grant_states` carry the space
 * with its organization, so neither can name another organization's space, while an audit event
 * keeps the id of a space that is gone.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { auditEvents, oauthClient, oauthGrantState, runReads, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { expectDbViolation } from "../../helpers/assertions.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedRun, seedSpace } from "../../helpers/seed.ts";

describe("references to a space", () => {
  let ctx: TestContext;
  let other: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "spaceref" });
    other = await createTestContext({ orgSlug: "spaceref-other" });
  });

  it("refuses a run read in another organization's space (run_reads_space_org_fk)", async () => {
    const agent = await seedPackage({ id: "@spaceref/agent", orgId: ctx.orgId });
    const run = await seedRun({
      packageId: agent.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    const read = (spaceId: string) =>
      db.insert(runReads).values({
        runId: run.id,
        orgId: ctx.orgId,
        spaceId,
        recipientType: "user",
        recipientId: ctx.user.id,
      });

    await expectDbViolation(read(other.defaultSpaceId), /run_reads_space_org_fk/);
    await read(ctx.defaultSpaceId);
  });

  it("refuses an OAuth grant on another organization's space, and accepts one on the whole organization (oauth_grant_states_space_org_fk)", async () => {
    const clientId = "space-reference-client";
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      redirectUris: ["http://127.0.0.1:1/callback"],
      level: "instance",
    });
    const grant = (resource: string, spaceId: string | null) =>
      db
        .insert(oauthGrantState)
        .values({ userId: ctx.user.id, clientId, resource, orgId: ctx.orgId, spaceId });

    await expectDbViolation(
      grant("foreign", other.defaultSpaceId),
      /oauth_grant_states_space_org_fk/,
    );
    await grant("space", ctx.defaultSpaceId);
    await grant("organization", null);
  });

  it("keeps the space id of an audit event once the space is deleted", async () => {
    const space = await seedSpace({ orgId: ctx.orgId, name: "Gone" });
    const [event] = await db
      .insert(auditEvents)
      .values({
        orgId: ctx.orgId,
        spaceId: space.id,
        actorType: "user",
        actorId: ctx.user.id,
        action: "agent.updated",
        resourceType: "agent",
      })
      .returning({ id: auditEvents.id });

    await db.delete(spaces).where(eq(spaces.id, space.id));

    const [row] = await db.select().from(auditEvents).where(eq(auditEvents.id, event!.id));
    expect(row?.spaceId).toBe(space.id);
  });
});
