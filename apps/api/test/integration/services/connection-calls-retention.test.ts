// SPDX-License-Identifier: Apache-2.0

/**
 * The call journal's retention sweep, against a real database. The queue that calls it every day is
 * covered by the queue adapters' own tests.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { asc } from "drizzle-orm";
import { connectionCalls } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import {
  SWEEP_BATCH_SIZE,
  sweepExpiredConnectionCalls,
} from "../../../src/services/connection-calls-retention.ts";
import { deleteOrganization } from "../../../src/services/organizations.ts";

const RETENTION_DAYS = 90;
const EXPIRED = 91;
const RECENT = 89;

/** One row per age, in days: the ids follow the array's order, whatever the ages. */
async function seedCalls(agesInDays: number[], orgId: string = crypto.randomUUID()): Promise<void> {
  const now = Date.now();
  const rows = agesInDays.map((age) => ({
    orgId,
    spaceId: "spc_test",
    integrationId: "@test/integration",
    actorType: "user",
    actorId: "user_test",
    authMethod: "session",
    method: "GET",
    outcome: "200",
    durationMs: 12,
    createdAt: new Date(now - age * 86_400_000),
  }));
  // Postgres binds at most 65 535 parameters in one statement.
  for (let i = 0; i < rows.length; i += 2_000) {
    await db.insert(connectionCalls).values(rows.slice(i, i + 2_000));
  }
}

/** The ages, in days, of the rows left, by id. */
async function agesLeft(): Promise<number[]> {
  const rows = await db
    .select({ createdAt: connectionCalls.createdAt })
    .from(connectionCalls)
    .orderBy(asc(connectionCalls.id));
  return rows.map((row) => Math.round((Date.now() - row.createdAt.getTime()) / 86_400_000));
}

describe("sweepExpiredConnectionCalls", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("deletes the expired rows and keeps the recent ones", async () => {
    await seedCalls([400, EXPIRED, RECENT, 1]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(2);
    expect(await agesLeft()).toEqual([RECENT, 1]);
  });

  it("applies the window it is given", async () => {
    await seedCalls([EXPIRED, 31, 29]);

    expect(await sweepExpiredConnectionCalls(30)).toBe(2);
    expect(await agesLeft()).toEqual([29]);
  });

  it("deletes nothing from an empty journal, nor from one with no expired row", async () => {
    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(0);

    await seedCalls([RECENT, 1]);
    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(0);
    expect(await agesLeft()).toEqual([RECENT, 1]);
  });

  it("goes on past the first batch, and past one that expired whole", async () => {
    const expired = SWEEP_BATCH_SIZE + 3;
    await seedCalls([...Array<number>(expired).fill(EXPIRED), RECENT, 1]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(expired);
    expect(await agesLeft()).toEqual([RECENT, 1]);
  });

  it("stops between two batches once the process stops, the rest left to the next sweep", async () => {
    await seedCalls(Array<number>(SWEEP_BATCH_SIZE + 3).fill(EXPIRED));
    const stop = new AbortController();

    const sweep = sweepExpiredConnectionCalls(RETENTION_DAYS, stop.signal);
    stop.abort();
    expect(await sweep).toBe(SWEEP_BATCH_SIZE);
    expect(await agesLeft()).toEqual([EXPIRED, EXPIRED, EXPIRED]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS, stop.signal)).toBe(0);
    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(3);
  });

  it("judges each row on its own date where ids and dates disagree around the boundary", async () => {
    await seedCalls([EXPIRED, RECENT, EXPIRED, RECENT, 1, EXPIRED, 1]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(3);
    expect(await agesLeft()).toEqual([RECENT, RECENT, 1, 1]);
  });

  it("crosses a batch boundary with recent rows left behind it", async () => {
    // The first batch keeps one row and the expired ones resume in the second.
    await seedCalls([RECENT, ...Array<number>(SWEEP_BATCH_SIZE).fill(EXPIRED), RECENT]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(SWEEP_BATCH_SIZE);
    expect(await agesLeft()).toEqual([RECENT, RECENT]);
  });

  it("reads no further than the first batch with nothing expired", async () => {
    await seedCalls([...Array<number>(SWEEP_BATCH_SIZE).fill(RECENT), EXPIRED]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(0);
  });

  it("keeps a deleted organization's rows until their window closes", async () => {
    const ctx = await createTestContext({ orgSlug: "journalgone" });
    await seedCalls([EXPIRED, RECENT], ctx.orgId);

    await deleteOrganization(ctx.orgId);
    expect(await agesLeft()).toEqual([EXPIRED, RECENT]);

    expect(await sweepExpiredConnectionCalls(RETENTION_DAYS)).toBe(1);
    expect(await agesLeft()).toEqual([RECENT]);
  });
});
