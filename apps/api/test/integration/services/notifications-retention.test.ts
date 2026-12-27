// SPDX-License-Identifier: Apache-2.0

/**
 * The notifications' retention sweep, against a real database. The queue that calls it every day is
 * covered by the queue adapters' own tests.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { notifications } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { withEnv } from "../../helpers/env.ts";
import { deleteExpiredBatch, SWEEP_BATCH_SIZE } from "../../../src/lib/retention-sweep.ts";
import { sweepExpiredNotifications } from "../../../src/services/notifications-retention.ts";

// Ages either side of the default window, 90 days.
const EXPIRED = 91;
const RECENT = 89;

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

describe("sweepExpiredNotifications", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "retention" });
  });

  async function seed(rows: { age: number; read?: boolean }[]): Promise<void> {
    const values = rows.map(({ age, read }) => ({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      recipientType: "user" as const,
      recipientId: ctx.user.id,
      type: "agent_message" as const,
      readAt: read ? new Date() : null,
      createdAt: daysAgo(age),
    }));
    // Postgres binds at most 65 535 parameters in one statement.
    for (let i = 0; i < values.length; i += 2_000) {
      await db.insert(notifications).values(values.slice(i, i + 2_000));
    }
  }

  /** The ages, in days, of the rows left, oldest first. */
  async function agesLeft(): Promise<number[]> {
    const rows = await db.select({ createdAt: notifications.createdAt }).from(notifications);
    return rows
      .map((row) => Math.round((Date.now() - row.createdAt.getTime()) / 86_400_000))
      .sort((a, b) => b - a);
  }

  it("deletes the notifications past the window, read or not, and no other", async () => {
    await seed([
      { age: EXPIRED },
      { age: EXPIRED, read: true },
      { age: RECENT },
      { age: RECENT, read: true },
      { age: 1 },
    ]);

    expect(await sweepExpiredNotifications()).toBe(2);
    expect(await agesLeft()).toEqual([RECENT, RECENT, 1]);
    expect(await sweepExpiredNotifications()).toBe(0);
  });

  it("applies the window the instance sets", async () => {
    await seed([{ age: 31 }, { age: 29 }]);

    await withEnv({ NOTIFICATIONS_RETENTION_DAYS: "30" }, async () => {
      expect(await sweepExpiredNotifications()).toBe(1);
    });
    expect(await agesLeft()).toEqual([29]);
  });

  it("crosses a batch boundary, and stops after the batch in progress once the process stops", async () => {
    const backlog = Array.from({ length: SWEEP_BATCH_SIZE + 3 }, () => ({ age: EXPIRED }));
    await seed([...backlog, { age: RECENT }]);
    expect(await sweepExpiredNotifications(AbortSignal.abort())).toBe(SWEEP_BATCH_SIZE);
    expect(await agesLeft()).toHaveLength(4);

    await seed(backlog);
    expect(await sweepExpiredNotifications()).toBe(SWEEP_BATCH_SIZE + 6);
    expect(await agesLeft()).toEqual([RECENT]);
  });

  it("chooses a batch once, even when the table was last analyzed empty", async () => {
    const backlog = Array.from({ length: 100 }, () => ({ age: EXPIRED }));
    await seed(backlog);
    await db.delete(notifications);
    await db.execute(sql`ANALYZE notifications`);
    await seed(backlog);

    const deletion = deleteExpiredBatch(notifications, daysAgo(90)).getSQL();
    const plan = JSON.stringify(await db.execute(sql`EXPLAIN (ANALYZE) ${deletion}`));
    expect(await agesLeft()).toEqual([]);
    expect(new Set(plan.match(/loops=\d+/g))).toEqual(new Set(["loops=1"]));
  });

  describeRequiresPostgres("while a notice is being written", () => {
    it("keeps the expired notice a new event moves to now", async () => {
      await seed([{ age: EXPIRED }, { age: EXPIRED }]);
      const [bumped] = await db.select({ id: notifications.id }).from(notifications).limit(1);
      let swept: Promise<number> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .update(notifications)
          .set({ createdAt: new Date() })
          .where(eq(notifications.id, bumped!.id));
        swept = sweepExpiredNotifications();
        await waitsOn(await backendPid(tx));
      });
      expect(await swept).toBe(1);
      expect(await db.select({ id: notifications.id }).from(notifications)).toEqual([bumped!]);
    });
  });
});
