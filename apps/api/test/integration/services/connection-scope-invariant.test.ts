// SPDX-License-Identifier: Apache-2.0

/**
 * A connection's scope follows its owner, never its minting client (#2578): a member's row made in
 * a space is org-scoped (`space_id` NULL, the space it was made in kept as `origin_space_id`)
 * whatever client minted it, an end user's row serves its space. The client bounds where the row
 * is served (its reach), not what scope it carries, so a client that does not reach the space
 * cannot mint a connection there. Every write path keeps it: connect and reconnect.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { integrationConnections as ic } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  WHOLE_ORG_ACCESS,
  seedEndUser,
  seedOAuthClient,
  seedPackage,
  seedSpace,
} from "../../helpers/seed.ts";
import { saveIntegrationConnection } from "../../../src/services/integration-connections.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";

const INTEGRATION = "@orga/probe";
const AUTH_KEY = "oauth";
const SYSTEM_ID = "probe-system";

/** Rows whose scope is not their owner's: a member's row bound to a space, an end user's row bound to none. */
async function scopeViolations(): Promise<string[]> {
  const rows = await db
    .select({ id: ic.id })
    .from(ic)
    .where(
      or(
        and(isNull(ic.spaceId), isNotNull(ic.endUserId)),
        and(isNotNull(ic.spaceId), isNotNull(ic.userId)),
      ),
    );
  return rows.map((row) => row.id);
}

describe("connection scope follows the owner; the client bounds where it serves", () => {
  let ctx: TestContext;
  let spaceA: SpaceScope;
  let spaceB: SpaceScope;
  let member: Actor;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
    spaceA = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const b = await seedSpace({ orgId: ctx.orgId, name: "B" });
    spaceB = { orgId: ctx.orgId, spaceId: b.id };
    member = { type: "user", id: ctx.user.id };
    // Homed in a third space, so a client can reach A or B alone.
    const home = await seedSpace({ orgId: ctx.orgId, name: "Home" });
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      homeSpaceId: home.id,
      type: "integration",
      source: "local",
    });
  });

  const client = (
    spec: Parameters<typeof seedOAuthClient>[0] extends infer O ? Partial<O> : never,
  ) =>
    seedOAuthClient({ orgId: ctx.orgId, integrationId: INTEGRATION, authKey: AUTH_KEY, ...spec });

  function connect(
    scope: SpaceScope,
    actor: Actor,
    clientRef?: string,
    connectionId?: string,
  ): ReturnType<typeof saveIntegrationConnection> {
    return saveIntegrationConnection(scope, {
      packageId: INTEGRATION,
      authKey: AUTH_KEY,
      accountId: "account-1",
      credentials: { access_token: "t" },
      actor,
      ...(clientRef !== undefined ? { clientRef } : {}),
      ...(connectionId !== undefined ? { connectionId } : {}),
    });
  }

  it("a member's connection is org-scoped whatever client minted it", async () => {
    const wholeOrg = await client({ access: WHOLE_ORG_ACCESS, isDefault: true });
    const onlyA = await client({ access: { spaceIds: [spaceA.spaceId] } });
    const onlyB = await client({ access: { spaceIds: [spaceB.spaceId] } });
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: spaceA.spaceId });

    for (const [scope, ref] of [
      [spaceA, SYSTEM_ID],
      [spaceA, wholeOrg],
      [spaceA, undefined],
      [spaceB, SYSTEM_ID],
      [spaceA, onlyA],
      [spaceB, onlyB],
    ] as const) {
      const row = await connect(scope, member, ref);
      expect(row.scope, `${scope.spaceId} ${ref}`).toBe("org");
    }
    expect((await connect(spaceA, { type: "end_user", id: endUser.id }, SYSTEM_ID)).scope).toBe(
      "space",
    );
    expect(await scopeViolations()).toEqual([]);
    const [row] = await db
      .select()
      .from(ic)
      .where(and(isNotNull(ic.clientRef), eq(ic.clientRef, onlyB)));
    expect(row).toMatchObject({ originSpaceId: spaceB.spaceId, spaceId: null });
  });

  it("a reconnect through another client keeps the scope and restamps the client", async () => {
    const onlyA = await client({ access: { spaceIds: [spaceA.spaceId] } });
    const wholeOrg = await client({ access: WHOLE_ORG_ACCESS, isDefault: true });
    const first = await connect(spaceA, member, onlyA);
    expect(first.scope).toBe("org");

    const reconnected = await connect(spaceA, member, wholeOrg, first.id);
    expect(reconnected).toMatchObject({ id: first.id, scope: "org", spaceId: null });
    const [row] = await db.select().from(ic).where(eq(ic.id, first.id));
    expect(row).toMatchObject({
      spaceId: null,
      clientRef: wholeOrg,
      originSpaceId: spaceA.spaceId,
    });
    expect(await scopeViolations()).toEqual([]);
  });

  it("a client that does not reach the space cannot mint a connection there (409 client_reach_too_narrow)", async () => {
    const onlyB = await client({ access: { spaceIds: [spaceB.spaceId] } });
    await expect(connect(spaceA, member, onlyB)).rejects.toMatchObject({
      status: 409,
      code: "client_reach_too_narrow",
      extensions: { space_ids: [spaceA.spaceId] },
    });
    expect(await db.select().from(ic)).toHaveLength(0);

    // The same client mints in the space it reaches.
    expect((await connect(spaceB, member, onlyB)).scope).toBe("org");
  });

  it("refuses restamping an org-scoped connection through a client that misses a space it is used in", async () => {
    const onlyA = await client({ access: { spaceIds: [spaceA.spaceId] } });
    const onlyB = await client({ access: { spaceIds: [spaceB.spaceId] } });
    const row = await connect(spaceA, member, onlyA);

    await expect(connect(spaceA, member, onlyB, row.id)).rejects.toMatchObject({
      status: 409,
      code: "client_reach_too_narrow",
    });
    const [after] = await db.select().from(ic).where(eq(ic.id, row.id));
    expect(after).toMatchObject({ spaceId: null, clientRef: onlyA });
  });
});
