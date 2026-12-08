// SPDX-License-Identifier: Apache-2.0

/**
 * `withdrawPlacementPairs` takes the `space_packages` row before the schedules, the order every
 * writer of a placement and its schedules takes (`assertScheduleAgentActive`, the input-settings
 * writers): a writer holding the row then asking for a schedule never deadlocks a withdrawal.
 */

import { beforeEach, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { schedules, spacePackages } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { seedPackage, seedPackageShare, seedSchedule, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { withdrawPlacementPairs } from "../../../src/services/package-placement.ts";

const AGENT = "@withdraw-race/agent";

describeRequiresPostgres("a withdrawal locks the placement row before the schedules", () => {
  let ctx: TestContext;
  let teamId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "withdraw-race" });
    teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team" })).id;
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: ctx.defaultSpaceId,
    });
    await seedPackageShare(teamId, AGENT);
  });

  it("waits for a writer holding the row then a schedule, and disables the schedule after it", async () => {
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: teamId,
      packageId: AGENT,
      userId: ctx.user.id,
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const writer = db.transaction(async (tx) => {
      await tx
        .select({ spaceId: spacePackages.spaceId })
        .from(spacePackages)
        .where(and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId)))
        .for("update");
      locked.resolve(await backendPid(tx));
      await release.promise;
      await tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(eq(schedules.id, schedule.id))
        .for("update");
    });
    const writerPid = await locked.promise;
    const withdrawal = db.transaction((tx) =>
      withdrawPlacementPairs(tx, [{ packageId: AGENT, spaceId: teamId }]),
    );
    withdrawal.catch(() => {});
    try {
      await waitsOn(writerPid);
    } finally {
      release.resolve();
    }
    await writer;

    expect(await withdrawal).toEqual({
      removed: [{ packageId: AGENT, spaceId: teamId }],
      disabledScheduleIds: [schedule.id],
    });
    const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(after).toMatchObject({ enabled: false, disabledReason: "package_removed" });
  });
});
