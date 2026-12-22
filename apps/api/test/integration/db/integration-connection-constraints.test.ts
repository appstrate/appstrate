// SPDX-License-Identifier: Apache-2.0

/**
 * Constraints of `integration_connections` on where a connection lives: an end user's stays in a
 * space, an org-scoped one alone records the space it was made in (`origin_space_id`, of its own
 * organization), and a label is unique per owner within one scope.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { expectDbViolation } from "../../helpers/assertions.ts";
import { createTestContext, createTestUser, type TestContext } from "../../helpers/auth.ts";
import { seedEndUser, seedSpace } from "../../helpers/seed.ts";
import { seedConnectionTestIntegration } from "../../helpers/run-connection-fixtures.ts";

const INTEGRATION = "@connscope/integration";

describe("integration_connections — scope, origin and label", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "connscope" });
    await seedConnectionTestIntegration(ctx, INTEGRATION);
  });

  const connect = (fields: Partial<typeof integrationConnections.$inferInsert> = {}) =>
    db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: "primary",
        accountId: crypto.randomUUID(),
        orgId: ctx.orgId,
        spaceId: null,
        userId: ctx.user.id,
        credentialsEncrypted: "x",
        label: "Work",
        ...fields,
      })
      .returning({ id: integrationConnections.id });

  it("refuses an end user's connection outside a space", async () => {
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const owner = { userId: null, endUserId: endUser.id };
    await expectDbViolation(connect(owner), /integration_connections_end_user_is_space/);
    await connect({ ...owner, spaceId: ctx.defaultSpaceId });
  });

  it("refuses an origin on a space-scoped connection", async () => {
    const scoped = { spaceId: ctx.defaultSpaceId, originSpaceId: ctx.defaultSpaceId };
    await expectDbViolation(connect(scoped), /integration_connections_origin_is_org/);
  });

  it("refuses an origin in another organization", async () => {
    const other = await createTestContext({ orgSlug: "connscope-other" });
    await expectDbViolation(
      connect({ originSpaceId: other.defaultSpaceId }),
      /integration_connections_origin_space_org_fk/,
    );
  });

  it("keeps the connection, without its origin, when the origin space is deleted", async () => {
    const space = await seedSpace({ orgId: ctx.orgId, name: "Gone" });
    const [row] = await connect({ originSpaceId: space.id });

    await db.delete(spaces).where(eq(spaces.id, space.id));

    expect(
      await db
        .select({
          orgId: integrationConnections.orgId,
          originSpaceId: integrationConnections.originSpaceId,
        })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, row!.id)),
    ).toEqual([{ orgId: ctx.orgId, originSpaceId: null }]);
  });

  it("holds a label once per owner and scope", async () => {
    const colleague = await createTestUser();
    await connect();
    await expectDbViolation(connect(), /idx_integration_conn_owner_label/);
    // Another scope of the same owner, then another owner, are other keys.
    await connect({ spaceId: ctx.defaultSpaceId });
    await expectDbViolation(
      connect({ spaceId: ctx.defaultSpaceId }),
      /idx_integration_conn_owner_label/,
    );
    await connect({ userId: colleague.id });
  });
});
