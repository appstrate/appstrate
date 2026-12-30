// SPDX-License-Identifier: Apache-2.0

/**
 * The end of a message reads the ones it follows, locking their `run_reads` rows in key order
 * (`unreadToRead`): two messages that finish together read the same rows, and never deadlock.
 */

import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runReads } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";

const AGENT = "@read-race/agent";

describeRequiresPostgres("a message that finishes", () => {
  it("locks the read rows of the messages it follows in key order", async () => {
    await truncateAll();
    const ctx = await createTestContext({ orgSlug: "read-race" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const message = (id: string, minute: number, previousRunId?: string) =>
      seedRun({
        ...scope,
        id,
        packageId: AGENT,
        userId: ctx.user.id,
        status: "success",
        startedAt: new Date(Date.UTC(2026, 11, 1, 10, minute)),
        previousRunId,
        conversationId: previousRunId && high,
      });
    // The higher key is written first: a scan that is not ordered meets it first.
    const [low, high] = ["run_a", "run_b"];
    await message(high, 0);
    await message(low, 1, high);
    await message("run_c", 2, low);
    for (const runId of [high, low]) {
      await db
        .insert(runReads)
        .values({ ...scope, runId, recipientType: "user", recipientId: ctx.user.id });
    }
    const lockRow = (executor: Pick<typeof db, "select">, runId: string) =>
      executor
        .select({ runId: runReads.runId })
        .from(runReads)
        .where(eq(runReads.runId, runId))
        .for("update", { skipLocked: true });

    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await lockRow(tx, low);
      locked.resolve(await backendPid(tx));
      await release.promise;
    });
    const holderPid = await locked.promise;
    const end = recordRunFinished(scope, "run_c");
    try {
      await waitsOn(holderPid);
      expect(await lockRow(db, high)).toEqual([{ runId: high }]);
    } finally {
      release.resolve();
      await Promise.all([holder, end]);
    }

    const unread = (await db.select().from(runReads)).filter(({ readAt }) => readAt === null);
    expect(unread.map(({ runId }) => runId)).toEqual(["run_c"]);
  });
});
