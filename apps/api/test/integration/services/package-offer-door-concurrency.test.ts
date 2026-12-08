// SPDX-License-Identifier: Apache-2.0

/**
 * An activation door writing in a personal space an offer reaches, racing what takes that space
 * out of the reach, leaves no row standing on the offer: behind the `packages` lock of a narrowing
 * through `PUT …/access`, and by re-reading the reach behind the organization row for a conversion,
 * which takes no package lock. And the personal-space sweeper takes the packages it re-homes before
 * the organization row, as the doors do.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import {
  seedOrgOffer,
  seedPackage,
  seedPublishedVersion,
  seedSchedule,
  seedSpace,
} from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { lockOrganizationRow } from "../../../src/lib/db-helpers.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { reconcilePlacementsAfterRehome } from "../../../src/services/package-placement.ts";
import {
  retractOffersFromSpaces,
  setPackageAccess,
} from "../../../src/services/package-org-offers.ts";
import { emptyAndDeletePersonalSpace } from "../../../src/services/spaces.ts";

const AGENT = "@door-race/agent";
const PERSONAL_ONLY = { allPersonalSpaces: true, allTeamSpaces: false } as const;

describeRequiresPostgres("an activation door serializes with a shrinking reach", () => {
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

  /** Resolves once `count` lock requests wait; throws after 5 s. */
  const waiting = async (count: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const [row] = toRows<{ n: number }>(
        await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`),
      );
      if (row!.n >= count) return;
      await Bun.sleep(10);
    }
    throw new Error(`fewer than ${count} lock requests ever waited`);
  };

  it("a door racing a narrowing of the personal axis through PUT …/access waits behind its package lock", async () => {
    await seedPublishedVersion(AGENT, "0.1.0");
    await seedOrgOffer(ctx.orgId, AGENT, PERSONAL_ONLY);
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    // Holds the organization row so the writer, holding `packages` FOR UPDATE, waits on it.
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
      locked.resolve(await backendPid(tx));
      await release.promise;
    });
    const blockerPid = await locked.promise;
    const writer = setPackageAccess({
      orgId: ctx.orgId,
      packageId: AGENT,
      actor: ctx.user.id,
      next: { allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [] },
      mayOffer: true,
      placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
      destinations: new Map(),
    });
    writer.catch(() => {});
    let door: Promise<unknown> | undefined;
    try {
      // The writer waits on the organization row, holding `packages` FOR UPDATE; the door waits on
      // that lock.
      await waitsOn(blockerPid);
      door = activatePackage({ orgId: ctx.orgId, spaceId }, AGENT);
      door.catch(() => {});
      await waiting(2);
    } finally {
      release.resolve();
      await blocker;
    }
    await writer;
    await expect(door).rejects.toMatchObject({ status: 409 });
    expect(await db.select().from(spacePackages)).toEqual([]);
  });

  it("a door racing a conversion to a team space re-reads the reach behind the organization row", async () => {
    await seedOrgOffer(ctx.orgId, AGENT, PERSONAL_ONLY);
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    // `convertPersonalSpaceToTeam`'s writes, under the organization row lock held open while the
    // door runs: the service opens its own transaction, which this race cannot hold open.
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
      await tx
        .update(spaces)
        .set({ ownerUserId: null, orphanedAt: null })
        .where(eq(spaces.id, spaceId));
      await retractOffersFromSpaces(tx, ctx.orgId, eq(spaces.id, spaceId));
      locked.resolve(await backendPid(tx));
      await release.promise;
    });
    const blockerPid = await locked.promise;
    const door = activatePackage({ orgId: ctx.orgId, spaceId }, AGENT);
    door.catch(() => {});
    try {
      await waitsOn(blockerPid);
    } finally {
      release.resolve();
      await blocker;
    }
    await expect(door).rejects.toMatchObject({ status: 404 });
    expect(await db.select().from(spacePackages)).toEqual([]);
  });

  it("the sweeper takes a package it re-homes before the organization row, as a door does", async () => {
    const homed = "@door-race/homed";
    await seedPackage({ id: homed, orgId: ctx.orgId, type: "agent", homeSpaceId: spaceId });
    await seedOrgOffer(ctx.orgId, homed, PERSONAL_ONLY);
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
    await seedOrgOffer(ctx.orgId, AGENT, PERSONAL_ONLY);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      userId: ctx.user.id,
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    // Widens the offer to every team space under the organization row: a move reading the reach
    // before that lock would withdraw the previous home the offer now reaches.
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
      await tx
        .update(orgPackageOffers)
        .set({ allTeamSpaces: true })
        .where(eq(orgPackageOffers.packageId, AGENT));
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
