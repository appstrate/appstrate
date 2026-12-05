// SPDX-License-Identifier: Apache-2.0

/**
 * An activation door writing in a personal space an offer reaches, racing what takes that space
 * out of the reach (a demotion, a personal-to-team conversion): the door waits on the organization
 * row lock and re-reads the reach, so no row standing on the offer outlives the retraction.
 */

import { beforeEach, expect, it } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { organizationMembers, spacePackages, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { seedOrgOffer, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { lockOrganizationRow, type Tx } from "../../../src/lib/db-helpers.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  retractAdminOffersFromPersonalSpace,
  retractPersonalOffersFromConvertedSpace,
} from "../../../src/services/package-org-offers.ts";

const AGENT = "@door-race/agent";

describeRequiresPostgres("an activation door serializes with a shrinking reach", () => {
  let ctx: TestContext;
  let ownerId: string;
  let personalSpaceId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "door-race" });
    ownerId = (await memberContext(ctx, "admin")).user.id;
    personalSpaceId = (
      await seedSpace({
        orgId: ctx.orgId,
        name: "Personal",
        ownerUserId: ownerId,
        visibility: "private",
      })
    ).id;
    await seedPackage({
      id: AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: ctx.defaultSpaceId,
    });
  });

  /** Some lock request of another backend waits on `blockerPid`. */
  async function waitsOn(blockerPid: number) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = toRows<{ waiting: boolean }>(
        await db.execute(
          sql`SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE NOT granted AND ${blockerPid} = ANY(pg_blocking_pids(pid))
          ) AS waiting`,
        ),
      );
      if (rows[0]!.waiting) return;
      await Bun.sleep(10);
    }
    throw new Error("the door never waited on the blocker");
  }

  /** `shrink` runs under the organization row lock, held open while the door runs. */
  async function raceDoor(shrink: (tx: Tx) => Promise<unknown>, refusal: number) {
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
      await shrink(tx);
      locked.resolve(
        toRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid,
      );
      await release.promise;
    });
    const blockerPid = await locked.promise;
    const door = activatePackage({ orgId: ctx.orgId, spaceId: personalSpaceId }, AGENT);
    door.catch(() => {});
    try {
      await waitsOn(blockerPid);
    } finally {
      release.resolve();
      await blocker;
    }
    await expect(door).rejects.toMatchObject({ status: refusal });
    const rows = await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.spaceId, personalSpaceId), eq(spacePackages.packageId, AGENT)));
    expect(rows).toEqual([]);
  }

  it("a door racing a demotion sees the reach the demotion leaves", async () => {
    await seedOrgOffer(ctx.orgId, AGENT, { personalSpaces: "admins", allTeamSpaces: false });
    await raceDoor(async (tx) => {
      await tx
        .update(organizationMembers)
        .set({ role: "member" })
        .where(
          and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, ownerId)),
        );
      await retractAdminOffersFromPersonalSpace(tx, ctx.orgId, ownerId);
    }, 409);
  });

  it("a door racing a conversion to a team space sees the reach the conversion leaves", async () => {
    await seedOrgOffer(ctx.orgId, AGENT, { personalSpaces: "all", allTeamSpaces: false });
    await raceDoor(async (tx) => {
      await tx
        .update(spaces)
        .set({ ownerUserId: null, orphanedAt: null })
        .where(eq(spaces.id, personalSpaceId));
      await retractPersonalOffersFromConvertedSpace(tx, ctx.orgId, personalSpaceId);
    }, 404);
  });
});
