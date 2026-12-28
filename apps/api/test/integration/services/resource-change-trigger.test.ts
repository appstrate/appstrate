// SPDX-License-Identifier: Apache-2.0

/**
 * The `notify_resource_change` statement trigger (`packages/db/src/notify.ts`): real writes on
 * every table of `RESOURCE_TABLES`, and the `resource_change` frames Postgres delivers for them.
 * The fan-out half (who receives a frame) is `realtime-change-feed.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, createTestUser, type TestContext } from "../../helpers/auth.ts";
import { seedEndUser, seedPackage, seedRun, seedSpace } from "../../helpers/seed.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import {
  createNotifyTriggers,
  RESOURCE_TABLES,
  resourceChangeTriggers,
} from "@appstrate/db/notify";
import { listenClient } from "@appstrate/db/client";
import {
  integrationConnectionShares,
  integrationConnections,
  notifications,
  organizationMembers,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { RESOURCE_TYPES } from "@appstrate/shared-types";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { abandonRun } from "../../../src/services/run-abandon.ts";
import { markNotificationRead } from "../../../src/services/state/notifications.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";

interface Frame {
  type: string;
  operation: string;
  org_id: string;
  ids: string[] | null;
  user_ids: string[] | null;
}

const frames: Frame[] = [];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Every write of a test is awaited before this runs; a grace window lets the NOTIFY land. */
async function settle(): Promise<void> {
  await wait(100);
}

const INTEG = "@rcorg/svc";

describe("notify_resource_change trigger", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    await createNotifyTriggers(db);
    await listenClient.listen("resource_change", (raw) => {
      try {
        frames.push(JSON.parse(raw) as Frame);
      } catch {
        // not a trigger payload: see the membership_change listener below
      }
    });
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rcorg" });
    await seedPackage({
      id: INTEG,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localIntegrationManifest({
        name: INTEG,
        version: "1.0.0",
        auths: {
          primary: {
            type: "api_key",
            authorizedUris: ["https://api.example.com/**"],
            credentialFields: ["api_key"],
            delivery: httpHeaderDelivery({ name: "Authorization", field: "api_key" }),
          },
        },
      }),
    });
    await settle();
    frames.length = 0;
  });

  /** Frames of this test's org only: the listener is shared with every earlier write. */
  const ofOrg = () => frames.filter((f) => f.org_id === ctx.orgId);
  /** The frame of a write on the caller's own connections. */
  const ownConnection = (operation: string, ids: string[] | null): Frame => ({
    type: "connection",
    operation,
    org_id: ctx.orgId,
    ids,
    user_ids: [ctx.user.id],
  });

  function connectionValues(label: string) {
    return {
      integrationId: INTEG,
      authKey: "primary",
      accountId: label,
      label,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "v1" } }),
      scopesGranted: [],
    };
  }

  async function insertConnections(count: number): Promise<string[]> {
    const rows = await db
      .insert(integrationConnections)
      .values(Array.from({ length: count }, (_, i) => connectionValues(`acct-${i}`)))
      .returning({ id: integrationConnections.id });
    return rows.map((r) => r.id);
  }

  it("registers only resource types the client knows", () => {
    for (const entry of Object.values(RESOURCE_TABLES)) {
      expect(Object.keys(RESOURCE_TYPES)).toContain(entry.type);
    }
  });

  it("announces an insert, an update and a delete of a connection", async () => {
    const [id] = await insertConnections(1);
    await db
      .update(integrationConnections)
      .set({ label: "renamed" })
      .where(eq(integrationConnections.id, id!));
    await db.delete(integrationConnections).where(eq(integrationConnections.id, id!));
    await settle();

    expect(ofOrg()).toEqual([
      ownConnection("INSERT", [id!]),
      ownConnection("UPDATE", [id!]),
      ownConnection("DELETE", [id!]),
    ]);
  });

  it("emits nothing for a token refresh, but a credential death is a change", async () => {
    const [id] = await insertConnections(1);
    await settle();
    frames.length = 0;

    // The refresh write-back: credential, expiry and the sweep's bookkeeping only.
    await db
      .update(integrationConnections)
      .set({
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "v2" } }),
        expiresAt: new Date(Date.now() + 3_600_000),
        refreshFailureCount: 0,
        refreshCheckedAt: new Date(),
        updatedAt: new Date(),
        // Rewritten to the value it already holds, as `persistCredentialBundle` does.
        needsReconnection: false,
      })
      .where(eq(integrationConnections.id, id!));
    await settle();
    expect(ofOrg()).toEqual([]);

    await db
      .update(integrationConnections)
      .set({ needsReconnection: true, updatedAt: new Date() })
      .where(eq(integrationConnections.id, id!));
    await settle();
    expect(ofOrg()).toEqual([ownConnection("UPDATE", [id!])]);
  });

  it("keeps only the rows an UPDATE statement really changed", async () => {
    const [a, b] = await insertConnections(2);
    await settle();
    frames.length = 0;

    await db
      .update(integrationConnections)
      .set({
        label: sql`CASE WHEN ${integrationConnections.id} = ${a!}::uuid THEN 'moved' ELSE ${integrationConnections.label} END`,
        updatedAt: new Date(),
      })
      .where(inArray(integrationConnections.id, [a!, b!]));
    await settle();
    expect(ofOrg()).toEqual([ownConnection("UPDATE", [a!])]);
  });

  it("announces a share insert and delete as an update of the connection", async () => {
    // Org-scoped (`space_id` NULL): only such a connection is shared into another space.
    const [row] = await db
      .insert(integrationConnections)
      .values({ ...connectionValues("org-scoped"), spaceId: null })
      .returning({ id: integrationConnections.id });
    const id = row!.id;
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    await settle();
    frames.length = 0;

    await db
      .insert(integrationConnectionShares)
      .values({ connectionId: id, spaceId: team.id, orgId: ctx.orgId });
    await db
      .delete(integrationConnectionShares)
      .where(eq(integrationConnectionShares.connectionId, id));
    await settle();

    expect(ofOrg()).toEqual([ownConnection("UPDATE", [id]), ownConnection("UPDATE", [id])]);
  });

  it("emits nothing for an end-user's connection, which no dashboard user owns", async () => {
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    await db
      .insert(integrationConnections)
      .values({ ...connectionValues("end-user"), userId: null, endUserId: endUser.id });
    await settle();
    expect(ofOrg()).toEqual([]);
  });

  it("frames a share for the owner of its connection, not for the sharer", async () => {
    const owner = await createTestContext({ orgSlug: "rcorg-owner" });
    const [row] = await db
      .insert(integrationConnections)
      .values({
        ...connectionValues("owned"),
        orgId: owner.orgId,
        spaceId: null,
        userId: owner.user.id,
      })
      .returning({ id: integrationConnections.id });
    const team = await seedSpace({ orgId: owner.orgId, name: "Team" });
    await settle();
    frames.length = 0;

    await db
      .insert(integrationConnectionShares)
      .values({ connectionId: row!.id, spaceId: team.id, orgId: owner.orgId });
    await settle();
    expect(frames.filter((f) => f.org_id === owner.orgId)).toEqual([
      {
        type: "connection",
        operation: "UPDATE",
        org_id: owner.orgId,
        ids: [row!.id],
        user_ids: [owner.user.id],
      },
    ]);
  });

  it("deleting a connection with shares frames its delete for the owner and no share frame", async () => {
    const [row] = await db
      .insert(integrationConnections)
      .values({ ...connectionValues("with-shares"), spaceId: null })
      .returning({ id: integrationConnections.id });
    const id = row!.id;
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    await db
      .insert(integrationConnectionShares)
      .values({ connectionId: id, spaceId: team.id, orgId: ctx.orgId });
    await settle();
    frames.length = 0;

    await db.delete(integrationConnections).where(eq(integrationConnections.id, id));
    await settle();
    expect(ofOrg()).toEqual([ownConnection("DELETE", [id])]);
  });

  it("announces a membership gained, lost, re-roled and moved", async () => {
    const memberships: Array<{ user_id: string; org_id: string; op: string }> = [];
    // The listener outlives this file (the listen client has no unlisten): a throw on a later
    // file's malformed payload would be an uncaught error failing whichever test is running.
    await listenClient.listen("membership_change", (raw) => {
      try {
        memberships.push(JSON.parse(raw));
      } catch {
        // not a trigger payload
      }
    });
    const joiner = await createTestUser();
    const second = await createTestContext({ orgSlug: "rcorg-membership" });
    await settle();
    memberships.length = 0;
    const mine = () =>
      memberships.filter((m) => m.user_id === joiner.id).sort((a, b) => a.op.localeCompare(b.op));

    await db
      .insert(organizationMembers)
      .values({ orgId: ctx.orgId, userId: joiner.id, role: "member" });
    await settle();
    expect(mine()).toEqual([{ user_id: joiner.id, org_id: ctx.orgId, op: "added" }]);

    memberships.length = 0;
    await db
      .update(organizationMembers)
      .set({ role: "admin" })
      .where(eq(organizationMembers.userId, joiner.id));
    await settle();
    expect(mine()).toEqual([{ user_id: joiner.id, org_id: ctx.orgId, op: "role_changed" }]);

    memberships.length = 0;
    await db
      .update(organizationMembers)
      .set({ orgId: second.orgId })
      .where(eq(organizationMembers.userId, joiner.id));
    await settle();
    expect(mine()).toEqual([
      { user_id: joiner.id, org_id: second.orgId, op: "added" },
      { user_id: joiner.id, org_id: ctx.orgId, op: "removed" },
    ]);

    memberships.length = 0;
    await db.delete(organizationMembers).where(eq(organizationMembers.userId, joiner.id));
    await settle();
    expect(mine()).toEqual([{ user_id: joiner.id, org_id: second.orgId, op: "removed" }]);
  });

  it("emits ONE frame with every id of a multi-row statement", async () => {
    const ids = await insertConnections(3);
    await settle();

    const inserted = ofOrg();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.operation).toBe("INSERT");
    expect([...inserted[0]!.ids!].sort()).toEqual([...ids].sort());
  });

  it("drops the id list past 100 ids", async () => {
    await insertConnections(101);
    await settle();

    expect(ofOrg()).toEqual([ownConnection("INSERT", null)]);
  });

  it("addresses a notification frame to its user recipient, and an end-user's to nobody", async () => {
    const other = await createTestContext({ orgSlug: "rcorg-two" });
    await settle();
    frames.length = 0;

    const base = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, type: "run_failed" as const };
    const rows = await db
      .insert(notifications)
      .values([
        { ...base, recipientType: "user", recipientId: ctx.user.id },
        { ...base, recipientType: "user", recipientId: other.user.id },
        { ...base, recipientType: "end_user", recipientId: "eu_nobody" },
      ])
      .returning({ id: notifications.id, recipientId: notifications.recipientId });
    const idOf = (recipient: string) => rows.find((r) => r.recipientId === recipient)!.id;
    await settle();

    const byUser = (f: Frame) => f.user_ids?.[0] ?? "";
    expect(ofOrg().sort((x, y) => byUser(x).localeCompare(byUser(y)))).toEqual(
      [
        {
          type: "notification",
          operation: "INSERT",
          org_id: ctx.orgId,
          ids: [idOf(ctx.user.id)],
          user_ids: [ctx.user.id],
        },
        {
          type: "notification",
          operation: "INSERT",
          org_id: ctx.orgId,
          ids: [idOf(other.user.id)],
          user_ids: [other.user.id],
        },
      ].sort((x, y) => byUser(x).localeCompare(byUser(y))),
    );

    frames.length = 0;
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(eq(notifications.id, idOf("eu_nobody")));
    await settle();
    expect(ofOrg()).toEqual([]);
  });

  it("tells whoever a run waits for that it asks, then that it was settled, and no read between", async () => {
    const actor = { type: "user" as const, id: ctx.user.id };
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const asked = {
      packageId: null,
      ...scope,
      userId: actor.id,
      status: "input_required" as const,
    };
    const { id: runId } = await seedRun(asked);
    await recordRunFinished(scope, runId);
    const [notice] = await db.select({ id: notifications.id }).from(notifications);
    await markNotificationRead(scope, notice!.id, actor);
    await settle();
    const frame = {
      type: "notification",
      org_id: ctx.orgId,
      ids: [notice!.id],
      user_ids: [actor.id],
    };
    expect(ofOrg()).toEqual([{ ...frame, operation: "INSERT" }]);
    await abandonRun(scope, runId, { actor, runId: null });
    await settle();
    expect(ofOrg().slice(1)).toEqual([{ ...frame, operation: "UPDATE" }]);
  });

  it("emits nothing for a statement touching no row", async () => {
    await db
      .delete(integrationConnections)
      .where(eq(integrationConnections.id, crypto.randomUUID()));
    await settle();
    expect(ofOrg()).toEqual([]);
  });

  it("installs one trigger per event and table, idempotently", async () => {
    await createNotifyTriggers(db);
    const names = resourceChangeTriggers().map((t) => t.name);
    const result = await db.execute(
      sql`SELECT tgname FROM pg_trigger WHERE tgname LIKE '%_resource_change_%'`,
    );
    // `db.execute` yields `{ rows }` on PGlite and a bare array on postgres.js.
    const rows = ((result as { rows?: unknown[] }).rows ?? result) as Array<{ tgname: string }>;
    const installed = rows.map((r) => r.tgname);
    expect([...installed].sort()).toEqual([...names].sort());
  });
});
