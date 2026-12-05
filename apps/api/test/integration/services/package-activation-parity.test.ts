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
 * The table below is every cell of the rule: three package types × three row
 * states (no row, a row saying `false`, a row saying `true`) × two provenances
 * (org-local, and the deployment's own — `source = "system"`, plus the
 * `SYSTEM_INTEGRATIONS` membership that decides an integration's default) ×
 * the offer's two axes (personal spaces × all team spaces) × the kind of space
 * asked about (a team space, an admin's and a member's personal space, the home).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { offerPersonalSpacesValues, packages, spacePackages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { seedOrgOffer, seedPackage, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import {
  activeHereSql,
  isActiveHere,
  placementVia,
} from "../../../src/services/package-activation.ts";
import {
  listAdminPersonalSpaceIds,
  offerReaches,
  offerReaching,
  placementReadFilter,
  placementRowJoin,
  spacesReachedBy,
  type OfferSpaceKind,
  type OrgOffer,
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

/** No offer, then every reach the two axes allow (`none` + `false` is no offer at all). */
const OFFERS: { label: string; offer: OrgOffer | null }[] = [
  { label: "not offered", offer: null },
  ...offerPersonalSpacesValues.flatMap((personalSpaces) =>
    [false, true]
      .filter((allTeamSpaces) => personalSpaces !== "none" || allTeamSpaces)
      .map((allTeamSpaces) => ({
        label: `offered personal=${personalSpaces} teams=${allTeamSpaces}`,
        offer: { personalSpaces, allTeamSpaces },
      })),
  ),
];

/** Where the question is asked, and the kind of space the offer's reach reads it as. */
const SPACES = {
  "a team space": "team",
  "an admin's personal space": "admin_personal",
  "a member's personal space": "member_personal",
  "the home": "team",
} as const satisfies Record<string, OfferSpaceKind>;

async function spaceOf(kind: keyof typeof SPACES): Promise<string> {
  if (kind === "a team space") return ctx.defaultSpaceId;
  if (kind === "the home") return elsewhere;
  const ownerUserId =
    kind === "an admin's personal space"
      ? ctx.user.id
      : (await memberContext(ctx, "member")).user.id;
  return (await seedSpace({ orgId: ctx.orgId, name: kind, ownerUserId, visibility: "private" })).id;
}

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
          for (const space of Object.keys(SPACES) as (keyof typeof SPACES)[]) {
            it(`${type} / ${source} / ${offerLabel} / ${label} / ${space}`, async () => {
              const spaceId = await spaceOf(space);
              const kind = SPACES[space];
              // The admin's personal spaces as production reads them, against what this test knows.
              const adminPersonal = (await listAdminPersonalSpaceIds(ctx.orgId)).has(spaceId);
              expect(adminPersonal).toBe(kind === "admin_personal");
              // The reach in SQL and its in-memory twin agree on this space.
              const reachedFromSql = (await spacesReachedBy(ctx.orgId, offer)).includes(spaceId);
              expect(reachedFromSql).toBe(offer !== null && offerReaches(offer, kind));
              // The offer as it reaches the space asked about, which is what the callers hold.
              const reaching = offerReaching(offer, kind);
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
              if (row) await seedSpacePackage(spaceId, id, { enabled: row.enabled });

              const fromSql = await sqlSaysActive(spaceId, id);
              const fromTs = isActiveHere({ id, type, source, orgOffer: reaching }, row);
              expect(fromTs).toBe(fromSql);

              // Placement agrees too: `placementVia` names a provenance exactly where
              // `placementReadFilter` places the package.
              const homeSpaceId = source === "system" ? null : elsewhere;
              const pkg = { id, type, source, homeSpaceId, orgOffer: reaching };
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
              const reached =
                offer !== null &&
                (kind === "team"
                  ? offer.allTeamSpaces
                  : offer.personalSpaces === "all" ||
                    (offer.personalSpaces === "admins" && kind === "admin_personal"));
              expect(fromSql).toBe(row ? row.enabled : onByDefault || reached);
            });
          }
        }
      }
    }
  }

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
    await seedOrgOffer(ctx.orgId, id, { personalSpaces: "all", allTeamSpaces: true });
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
    expect(isActiveHere({ id, type: "integration", source: "system", orgOffer: null }, null)).toBe(
      false,
    );

    await seedOrgOffer(ctx.orgId, id, { personalSpaces: "all", allTeamSpaces: true });
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      isActiveHere(
        {
          id,
          type: "integration",
          source: "system",
          orgOffer: { personalSpaces: "all", allTeamSpaces: true },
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
    expect(isActiveHere({ id, type: "integration", source: "system", orgOffer: null }, null)).toBe(
      false,
    );

    // …and an explicit row still wins, in both directions.
    await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: true });
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      isActiveHere(
        { id, type: "integration", source: "system", orgOffer: null },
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
        isActiveHere({ id, type: "integration", source: "system", orgOffer: null }, null),
      ).toBe(true);

      await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: false });
      expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
      expect(
        isActiveHere(
          { id, type: "integration", source: "system", orgOffer: null },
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
    expect(isActiveHere({ id, type: "skill", source: "system", orgOffer: null }, undefined)).toBe(
      true,
    );
  });
});
