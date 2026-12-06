// SPDX-License-Identifier: Apache-2.0

/**
 * ONE definition of "active here", stated twice — and the two must agree.
 *
 * `services/package-activation.ts` carries the rule in SQL (`activeHereSql`,
 * consumed by the run gate, the hint listings, the per-type index pages and
 * the agents index) and in memory (`isActiveHere`, consumed by the two
 * activation doors, the integration resolver and the library's `state`). A
 * drift between them is not a cosmetic bug: it is a package the library shows
 * as off and the run gate lets through, or the reverse.
 *
 * The grid below is every cell of the rule in one team space: three package types × three
 * row states (no row, a row saying `false`, a row saying `true`) × two provenances (org-local,
 * and the deployment's own — `source = "system"`, plus the `SYSTEM_INTEGRATIONS` membership
 * that decides an integration's default) × every reach of an offer. The reach depends only on
 * the offer and the kind of space, so the kinds (a team space, an admin's and a member's
 * personal space, the home) are asked once, in their own test, the home with each row state.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { packages, spacePackages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { OFFERS, seedSpaceKinds } from "../../helpers/offer-reach-fixtures.ts";
import { seedOrgOffer, seedPackage, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import {
  activeHereSql,
  isActiveHere,
  placementVia,
} from "../../../src/services/package-activation.ts";
import {
  listAdminPersonalSpaceIds,
  listOffersReachingSpace,
  offerReaches,
  placementReadFilter,
  placementRowJoin,
  type OfferSpaceKind,
} from "../../../src/services/package-placement.ts";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import type { PackageType } from "@appstrate/core/validation";

getTestApp();

let ctx: TestContext;
/** A second space, whose rows must decide nothing in the space under test. */
let elsewhere: string;

const TYPES: PackageType[] = ["agent", "skill", "integration"];
const ROWS = [
  { label: "no row", row: null },
  { label: "a row saying false", row: { enabled: false } },
  { label: "a row saying true", row: { enabled: true } },
] as const;

/** Ship one platform client for the integration: it offers a client, it activates nothing. */
function seedSystemClient(integrationId: string): void {
  initSystemIntegrations([
    {
      id: integrationId,
      clients: [{ id: "parity-sys", auth_key: "oauth", client_id: "cid", client_secret: "sec" }],
    },
  ]);
}

/**
 * The SQL half, asked about ONE package in ONE space — with the join
 * `activeHereSql` documents.
 */
async function sqlSaysActive(spaceId: string, packageId: string): Promise<boolean> {
  const [hit] = await db
    .select({ active: sql<boolean>`${activeHereSql(spaceId)}` })
    .from(packages)
    .leftJoin(
      spacePackages,
      and(eq(spacePackages.packageId, packages.id), eq(spacePackages.spaceId, spaceId)),
    )
    .where(eq(packages.id, packageId))
    .limit(1);
  return hit!.active;
}

/** `placementReadFilter`, asked about ONE package in ONE space — the SQL twin of `placementVia`. */
async function sqlSaysPlaced(spaceId: string, packageId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: packages.id })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaceId))
    .where(and(eq(packages.id, packageId), placementReadFilter(spaceId)))
    .limit(1);
  return hit !== undefined;
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
  elsewhere = (await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" })).id;
  __resetSystemIntegrationsForTest();
});

describe("the SQL mirror and the in-memory twin answer the same, cell for cell", () => {
  for (const type of TYPES) {
    for (const source of ["local", "system"] as const) {
      for (const { label: offerLabel, offer } of OFFERS) {
        for (const { label, row } of ROWS) {
          it(`${type} / ${source} / ${offerLabel} / ${label}`, async () => {
            // The default space is a team space: only the team axis reaches it.
            const spaceId = ctx.defaultSpaceId;
            const offerReachesHere = offer !== null && offerReaches(offer, "team");
            const id = `@parity/${type}-${source}`;
            await seedPackage({
              id,
              orgId: source === "system" ? null : ctx.orgId,
              type,
              source,
              homeSpaceId: source === "system" ? null : elsewhere,
              draftManifest: { name: id, version: "0.1.0", type },
            });
            // Naming the integration in SYSTEM_INTEGRATIONS (it OFFERS a client) must
            // change nothing: both twins ignore it, so seed it in every integration cell.
            if (type === "integration") seedSystemClient(id);
            if (offer) await seedOrgOffer(ctx.orgId, id, offer);
            // The reach in SQL and its in-memory twin agree on this space.
            expect((await listOffersReachingSpace(spaceId, [id])).has(id)).toBe(offerReachesHere);
            if (row) await seedSpacePackage(spaceId, id, { enabled: row.enabled });

            const fromSql = await sqlSaysActive(spaceId, id);
            const fromTs = isActiveHere({ id, type, source, offerReachesHere }, row);
            expect(fromTs).toBe(fromSql);

            // Placement agrees too: `placementVia` names a provenance exactly where
            // `placementReadFilter` places the package.
            const homeSpaceId = source === "system" ? null : elsewhere;
            const pkg = { id, type, source, homeSpaceId, offerReachesHere };
            // Both kinds of row: a placement of the space's own, and one left by the offer.
            const placed = await sqlSaysPlaced(spaceId, id);
            for (const placedByOffer of [false, true]) {
              const via = placementVia(pkg, spaceId, row && { placedByOffer });
              expect(via !== null).toBe(placed);
            }

            // And the rule itself: the row wins, and the default or an offer
            // reaching the space only decide where the space has said nothing.
            // A system integration is NOT on by default (only the runtime-bound ones
            // are, none here): the catalog entries a space activates deliberately.
            const onByDefault = source === "system" && type !== "integration";
            expect(fromSql).toBe(row ? row.enabled : onByDefault || offerReachesHere);
          });
        }
      }
    }
  }

  it("every reach answers the same in each kind of space, in SQL and in memory", async () => {
    const spaces = { ...(await seedSpaceKinds(ctx)), home: elsewhere };
    const adminPersonal = await listAdminPersonalSpaceIds(ctx.orgId);
    expect(
      Object.entries(spaces).map(([kind, spaceId]) => [kind, adminPersonal.has(spaceId)]),
    ).toEqual([
      ["team", false],
      ["admin_personal", true],
      ["member_personal", false],
      ["home", false],
    ]);

    for (const [index, { label, offer }] of OFFERS.entries()) {
      const id = `@parity/kinds-${index}`;
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: elsewhere,
        draftManifest: { name: id, version: "0.1.0", type: "skill" },
      });
      if (offer) await seedOrgOffer(ctx.orgId, id, offer);
      for (const [space, spaceId] of Object.entries(spaces)) {
        const kind: OfferSpaceKind = space === "home" ? "team" : (space as OfferSpaceKind);
        const offerReachesHere = offer !== null && offerReaches(offer, kind);
        const cell = `${label} / ${space}`;
        expect({
          cell,
          reach: (await listOffersReachingSpace(spaceId, [id])).has(id),
        }).toEqual({ cell, reach: offerReachesHere });
        const fromSql = await sqlSaysActive(spaceId, id);
        const pkg = { id, type: "skill", source: "local", homeSpaceId: elsewhere } as const;
        expect({ cell, active: fromSql }).toEqual({
          cell,
          active: isActiveHere({ ...pkg, offerReachesHere }, null),
        });
        expect({ cell, active: fromSql }).toEqual({ cell, active: offerReachesHere });
        expect({
          cell,
          placed: placementVia({ ...pkg, offerReachesHere }, spaceId, null) !== null,
        }).toEqual({ cell, placed: await sqlSaysPlaced(spaceId, id) });
      }

      // The home as well, with each row state: its placement is the package's own.
      for (const [rowIndex, { label: rowLabel, row }] of ROWS.entries()) {
        if (!row) continue;
        const rowId = `${id}-row-${rowIndex}`;
        await seedPackage({
          id: rowId,
          orgId: ctx.orgId,
          type: "skill",
          homeSpaceId: elsewhere,
          draftManifest: { name: rowId, version: "0.1.0", type: "skill" },
        });
        if (offer) await seedOrgOffer(ctx.orgId, rowId, offer);
        await seedSpacePackage(elsewhere, rowId, { enabled: row.enabled });
        const pkg = {
          id: rowId,
          type: "skill",
          source: "local",
          homeSpaceId: elsewhere,
          offerReachesHere: offer !== null && offerReaches(offer, "team"),
        } as const;
        const cell = `${label} / home / ${rowLabel}`;
        expect({ cell, active: await sqlSaysActive(elsewhere, rowId) }).toEqual({
          cell,
          active: isActiveHere(pkg, row),
        });
        expect({ cell, placed: await sqlSaysPlaced(elsewhere, rowId) }).toEqual({
          cell,
          placed: placementVia(pkg, elsewhere, { placedByOffer: false }) !== null,
        });
      }
    }
  });

  it("an offer reaches only the organization it is made to", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    const id = "@parity/offered-elsewhere";
    await seedPackage({
      id,
      orgId: ctx.orgId,
      type: "skill",
      homeSpaceId: elsewhere,
      draftManifest: { name: id, version: "0.1.0", type: "skill" },
    });
    await seedOrgOffer(ctx.orgId, id);
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(await sqlSaysActive(other.defaultSpaceId, id)).toBe(false);
  });

  it("leaves a system integration named in SYSTEM_INTEGRATIONS inactive without a row, until an offer reaching the space or a row", async () => {
    const id = "@parity/named-in-env";
    await seedPackage({
      id,
      orgId: null,
      type: "integration",
      source: "system",
      draftManifest: { name: id, version: "0.1.0", type: "integration" },
    });
    seedSystemClient(id);
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
    expect(
      isActiveHere({ id, type: "integration", source: "system", offerReachesHere: false }, null),
    ).toBe(false);

    await seedOrgOffer(ctx.orgId, id);
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      isActiveHere(
        {
          id,
          type: "integration",
          source: "system",
          offerReachesHere: true,
        },
        null,
      ),
    ).toBe(true);
  });

  it("leaves a system-provenance integration the deployment does NOT offer inactive without a row", async () => {
    // The one narrowing in the rule, and the reason the default is not simply
    // `source = 'system'`: every bundled integration would otherwise be on in
    // every space, credentials and all.
    const id = "@parity/unoffered-integration";
    await seedPackage({
      id,
      orgId: null,
      type: "integration",
      source: "system",
      draftManifest: { name: id, version: "0.1.0", type: "integration" },
    });
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
    expect(
      isActiveHere({ id, type: "integration", source: "system", offerReachesHere: false }, null),
    ).toBe(false);

    // …and an explicit row still wins, in both directions.
    await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: true });
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      isActiveHere(
        { id, type: "integration", source: "system", offerReachesHere: false },
        { enabled: true },
      ),
    ).toBe(true);
  });

  it("switches a runtime-bound system integration on without a row, and keeps a row saying false", async () => {
    // The integration serves the run's own tools, so it is offered without a
    // `SYSTEM_INTEGRATIONS` entry; the space's explicit opt-out still wins.
    const id = "@appstrate/platform";
    const restore = await installRuntimeBoundSystemPackages();
    try {
      expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
      expect(
        isActiveHere({ id, type: "integration", source: "system", offerReachesHere: false }, null),
      ).toBe(true);

      await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: false });
      expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
      expect(
        isActiveHere(
          { id, type: "integration", source: "system", offerReachesHere: false },
          { enabled: false },
        ),
      ).toBe(false);
    } finally {
      restore();
    }
  });

  it("asks the space, not the table: another space's row decides nothing here", async () => {
    // The join is on (package, THIS space). Without it the rule reads any row
    // at all, which is a package switched off in one space going dark in every
    // other — the bug the explicit LEFT JOIN contract exists to prevent.
    //
    // The package has to be one whose default is ON, or the second read
    // answers `false` for the trivial reason and proves nothing: a local
    // package with no row here is inactive whether the join leaks or not.
    const id = "@parity/elsewhere";
    await seedPackage({
      id,
      orgId: null,
      type: "skill",
      source: "system",
      draftManifest: { name: id, version: "0.1.0", type: "skill" },
    });
    await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: false });
    const rows = await db
      .select({ packageId: spacePackages.packageId })
      .from(spacePackages)
      .where(and(eq(spacePackages.packageId, id), isNotNull(spacePackages.packageId)));
    expect(rows).toHaveLength(1);
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
    // Discriminant: the other space has no row, so the deployment default
    // decides there — `true`. A leaking join would answer `false`.
    expect(await sqlSaysActive(elsewhere, id)).toBe(true);
    expect(
      isActiveHere({ id, type: "skill", source: "system", offerReachesHere: false }, undefined),
    ).toBe(true);
  });
});
