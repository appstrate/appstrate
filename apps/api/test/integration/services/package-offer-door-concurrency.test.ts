// SPDX-License-Identifier: Apache-2.0

/**
 * An activation door writing in a personal space an offer reaches, racing what takes that space
 * out of the reach (a narrowing of the personal axis, a conversion): the door waits on the organization row lock and re-reads the reach, so no row
 * standing on the offer outlives the retraction.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, spacePackages, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { seedOrgOffer, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { lockOrganizationRow, type Tx } from "../../../src/lib/db-helpers.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { reconcilePlacementsAfterRehome } from "../../../src/services/package-placement.ts";
import { retractOffersFromSpaces } from "../../../src/services/package-org-offers.ts";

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

  const narrow = async (tx: Tx) => {
    await tx
      .update(orgPackageOffers)
      .set({ allPersonalSpaces: false, allTeamSpaces: true })
      .where(eq(orgPackageOffers.packageId, AGENT));
    await retractOffersFromSpaces(tx, ctx.orgId, eq(spaces.id, spaceId));
  };
  const convert = async (tx: Tx) => {
    await tx
      .update(spaces)
      .set({ ownerUserId: null, orphanedAt: null })
      .where(eq(spaces.id, spaceId));
    await retractOffersFromSpaces(tx, ctx.orgId, eq(spaces.id, spaceId));
  };

  for (const [name, offer, shrink, refusal] of [
    ["a narrowing of the personal axis", PERSONAL_ONLY, narrow, 409],
    ["a conversion to a team space", PERSONAL_ONLY, convert, 404],
  ] as const) {
    it(`a door racing ${name} sees the reach it leaves`, async () => {
      await seedOrgOffer(ctx.orgId, AGENT, offer);
      const locked = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      // `shrink` runs under the organization row lock, held open while the door runs.
      const blocker = db.transaction(async (tx) => {
        await lockOrganizationRow(tx, ctx.orgId);
        await shrink(tx);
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
      await expect(door).rejects.toMatchObject({ status: refusal });
      expect(await db.select().from(spacePackages)).toEqual([]);
    });
  }

  it("a home move reads the reach behind the organization row lock", async () => {
    const teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team" })).id;
    await seedOrgOffer(ctx.orgId, AGENT, PERSONAL_ONLY);
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const blocker = db.transaction(async (tx) => {
      await lockOrganizationRow(tx, ctx.orgId);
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
    await move;
  });
});
