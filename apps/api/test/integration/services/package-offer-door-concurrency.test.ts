// SPDX-License-Identifier: Apache-2.0

/**
 * Lock order of the offer's readers: the personal-space sweeper takes the packages it re-homes
 * before the organization row, as the doors do, and a home move reads the reach behind the
 * organization row lock.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { seedOrgOffer, seedPackage, seedSchedule, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { lockOrganizationRow } from "../../../src/lib/db-helpers.ts";
import { reconcilePlacementsAfterRehome } from "../../../src/services/package-placement.ts";
import { emptyAndDeletePersonalSpace } from "../../../src/services/spaces.ts";

const AGENT = "@door-race/agent";

describeRequiresPostgres("the offer is read behind the organization row lock", () => {
  let ctx: TestContext;
  let ownerId: string;
  let spaceId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "door-race" });
    ownerId = (await memberContext(ctx, "admin")).user.id;
    const personal = {
      orgId: ctx.orgId,
      name: "Personal",
      ownerUserId: ownerId,
      visibility: "private",
    } as const;
    spaceId = (await seedSpace(personal)).id;
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: ctx.defaultSpaceId,
    });
  });

  it("the sweeper takes a package it re-homes before the organization row, as a door does", async () => {
    const homed = "@door-race/homed";
    await seedPackage({ id: homed, orgId: ctx.orgId, type: "agent", homeSpaceId: spaceId });
    await seedOrgOffer(ctx.orgId, homed);
    await db
      .update(spaces)
      .set({ orphanedAt: new Date(Date.now() - 90 * 86_400_000) })
      .where(eq(spaces.id, spaceId));
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    // A door's first two locks, the package row then the organization row, split by the sweep.
    const door = db.transaction(async (tx) => {
      await tx.select().from(packages).where(eq(packages.id, homed)).for("share");
      locked.resolve(await backendPid(tx));
      await release.promise;
      await lockOrganizationRow(tx, ctx.orgId, "share");
    });
    const doorPid = await locked.promise;
    const sweep = emptyAndDeletePersonalSpace(ctx.orgId, spaceId);
    sweep.catch(() => {});
    try {
      await waitsOn(doorPid);
    } finally {
      release.resolve();
    }
    await door;
    expect((await sweep).counts).toEqual({ rehomedPackages: 1, deletedPackages: 0 });
  });

  it("a home move reads the reach behind the organization row lock", async () => {
    const teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team" })).id;
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      userId: ctx.user.id,
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    // Offers the package to every team space under the organization row: a move reading the reach
    // before that lock would withdraw the previous home the offer now reaches.
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
      await tx.insert(orgPackageOffers).values({ orgId: ctx.orgId, packageId: AGENT });
      locked.resolve(await backendPid(tx));
      await release.promise;
    });
    const blockerPid = await locked.promise;
    const move = db.transaction((tx) =>
      reconcilePlacementsAfterRehome(tx, {
        orgId: ctx.orgId,
        packageId: AGENT,
        newHomeSpaceId: teamId,
        previousHome: { spaceId: ctx.defaultSpaceId, keep: false },
      }),
    );
    move.catch(() => {});
    try {
      await waitsOn(blockerPid);
    } finally {
      release.resolve();
      await blocker;
    }
    expect(await move).toEqual({ kept: "offer", disabledScheduleIds: [] });
    const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(row).toMatchObject({ enabled: true });
  });
});
