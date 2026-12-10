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
 * that decides an integration's default) × offered or not. The reach depends on the offer and
 * the kind of space (a personal space derives it from its owner's teams), so the kinds are asked
 * once, in their own tests, with the decision rows of a personal space.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { packages, spaceMembers, spacePackages, spaceRoles } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { OFFERS, seedSpaceKinds } from "../../helpers/offer-reach-fixtures.ts";
import {
  seedOrgOffer,
  seedPackage,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
  seedSpaceRole,
} from "../../helpers/seed.ts";
import {
  activeHereSql,
  isActiveHere,
  placedSql,
  placementVia,
} from "../../../src/services/package-activation.ts";
import { reachesHereFor } from "../../../src/services/package-placement.ts";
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

/** The SQL half, asked about ONE package in ONE space. */
async function sqlSaysActive(spaceId: string, packageId: string): Promise<boolean> {
  const [hit] = await db
    .select({ active: sql<boolean>`${activeHereSql(spaceId)}` })
    .from(packages)
    .where(eq(packages.id, packageId))
    .limit(1);
  return hit!.active;
}

/** `placedSql`, asked about ONE package in ONE space — the SQL twin of `placementVia`. */
async function sqlSaysPlaced(spaceId: string, packageId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: packages.id })
    .from(packages)
    .where(and(eq(packages.id, packageId), placedSql(spaceId)))
    .limit(1);
  return hit !== undefined;
}

/** The in-memory twin, asked about the default (team) space with the package homed nowhere. */
function tsActive(
  pkg: { id: string; type: string; source: string; offerReachesHere: boolean },
  row: { enabled: boolean } | null | undefined,
): boolean {
  return isActiveHere(
    { ...pkg, homeSpaceId: null },
    ctx.defaultSpaceId,
    row && { ...row, placedByOffer: false },
  );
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
      for (const { label: offerLabel, offered } of OFFERS) {
        for (const { label, row } of ROWS) {
          it(`${type} / ${source} / ${offerLabel} / ${label}`, async () => {
            // The default space is a team space: only the team axis reaches it.
            const spaceId = ctx.defaultSpaceId;
            const offerReachesHere = offered;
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
            if (offered) await seedOrgOffer(ctx.orgId, id);
            if (row) await seedSpacePackage(spaceId, id, { enabled: row.enabled });

            const homeSpaceId = source === "system" ? null : elsewhere;
            const pkg = { id, type, source, homeSpaceId, offerReachesHere };
            const fromSql = await sqlSaysActive(spaceId, id);
            const fromTs = isActiveHere(pkg, spaceId, row && { ...row, placedByOffer: false });
            expect(fromTs).toBe(fromSql);

            // Placement agrees too: `placementVia` names a provenance exactly where
            // `placedSql` places the package (the row seeded here is the space's own).
            const via = placementVia(pkg, spaceId, row && { placedByOffer: false });
            expect(via !== null).toBe(await sqlSaysPlaced(spaceId, id));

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
    for (const [index, { label, offered }] of OFFERS.entries()) {
      const id = `@parity/kinds-${index}`;
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: elsewhere,
        draftManifest: { name: id, version: "0.1.0", type: "skill" },
      });
      if (offered) await seedOrgOffer(ctx.orgId, id);
      for (const [space, spaceId] of Object.entries(spaces)) {
        // A team space is reached by the offer, a personal one derives it through the default
        // team space, where its owner runs agents and reads it.
        const reaches = offered;
        const pkg = {
          id,
          type: "skill",
          source: "local",
          homeSpaceId: elsewhere,
          offerReachesHere: reaches,
        } as const;
        const cell = `${label} / ${space}`;
        // The home is placed whatever the offer; everywhere else only a reach places it.
        const placed = space === "home" || reaches;
        expect({
          cell,
          reach: !!(await reachesHereFor([id], [spaceId])).get(spaceId)?.has(id),
          sqlActive: await sqlSaysActive(spaceId, id),
          tsActive: isActiveHere(pkg, spaceId, null),
          sqlPlaced: await sqlSaysPlaced(spaceId, id),
          tsPlaced: placementVia(pkg, spaceId, null) !== null,
        }).toEqual({
          cell,
          reach: reaches,
          sqlActive: reaches,
          tsActive: reaches,
          sqlPlaced: placed,
          tsPlaced: placed,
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
      tsActive({ id, type: "integration", source: "system", offerReachesHere: false }, null),
    ).toBe(false);

    await seedOrgOffer(ctx.orgId, id);
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      tsActive(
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
      tsActive({ id, type: "integration", source: "system", offerReachesHere: false }, null),
    ).toBe(false);

    // …and an explicit row still wins, in both directions.
    await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: true });
    expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(true);
    expect(
      tsActive(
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
        tsActive({ id, type: "integration", source: "system", offerReachesHere: false }, null),
      ).toBe(true);

      await seedSpacePackage(ctx.defaultSpaceId, id, { enabled: false });
      expect(await sqlSaysActive(ctx.defaultSpaceId, id)).toBe(false);
      expect(
        tsActive(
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
      tsActive({ id, type: "skill", source: "system", offerReachesHere: false }, undefined),
    ).toBe(true);
  });
});

describe("a personal space derives from the teams where its owner may run and read, in SQL and in memory", () => {
  const ID = "@parity/derived";
  let team: string;
  let personal: string;
  let owner: string;

  /** Both twins asked about the personal space; `row` is its own decision row, if any. */
  async function ask(row: { enabled: boolean; placedByOffer: boolean } | null) {
    const reaches = !!(await reachesHereFor([ID], [personal])).get(personal)?.has(ID);
    const pkg = {
      id: ID,
      type: "skill",
      source: "local",
      homeSpaceId: elsewhere,
      offerReachesHere: reaches,
    };
    return {
      reaches,
      sqlActive: await sqlSaysActive(personal, ID),
      tsActive: isActiveHere(pkg, personal, row),
      sqlPlaced: await sqlSaysPlaced(personal, ID),
      tsPlaced: placementVia(pkg, personal, row) !== null,
    };
  }

  beforeEach(async () => {
    team = (await seedSpace({ orgId: ctx.orgId, name: "Product", visibility: "private" })).id;
    owner = (await memberContext(ctx, "member")).user.id;
    personal = (
      await seedSpace({ orgId: ctx.orgId, name: "Mine", ownerUserId: owner, visibility: "private" })
    ).id;
    await seedPackage({
      id: ID,
      orgId: ctx.orgId,
      type: "skill",
      homeSpaceId: elsewhere,
      draftManifest: { name: ID, version: "0.1.0", type: "skill" },
    });
  });

  const reached = {
    reaches: true,
    sqlActive: true,
    tsActive: true,
    sqlPlaced: true,
    tsPlaced: true,
  };
  const unreached = {
    reaches: false,
    sqlActive: false,
    tsActive: false,
    sqlPlaced: false,
    tsPlaced: false,
  };

  it("is reached and active where the package is active in a team its owner may run in and reads it", async () => {
    await seedSpaceMember({ spaceId: team, userId: owner, presetRole: "operator" });
    await seedSpacePackage(team, ID);
    expect(await ask(null)).toEqual(reached);
  });

  it("is not reached when that team switched the package off, or the owner lacks the run or the read", async () => {
    await seedSpaceMember({ spaceId: team, userId: owner, presetRole: "operator" });
    await seedSpacePackage(team, ID, { enabled: false });
    expect(await ask(null)).toEqual(unreached);

    await seedSpacePackage(team, ID, { enabled: true });
    // A viewer reads the skill without running agents; a runner runs them without reading it.
    for (const presetRole of ["viewer", "runner"] as const) {
      await db.update(spaceMembers).set({ presetRole }).where(eq(spaceMembers.spaceId, team));
      expect([presetRole, await ask(null)]).toEqual([presetRole, unreached]);
    }
  });

  it("asks the read of the package's own type, whatever else the owner reads", async () => {
    const BY_TYPE = {
      agent: "@parity/derived-agent",
      skill: "@parity/derived-skill",
      integration: "@parity/derived-integration",
    } as const;
    for (const [type, id] of Object.entries(BY_TYPE) as [PackageType, string][]) {
      await seedPackage({ id, orgId: ctx.orgId, type, homeSpaceId: elsewhere });
      await seedSpacePackage(team, id);
    }
    const role = await seedSpaceRole({ orgId: ctx.orgId, permissions: [] });
    await seedSpaceMember({
      spaceId: team,
      userId: owner,
      presetRole: null,
      customRoleId: role.id,
    });
    const derivedWith = async (read: string[]) => {
      await db
        .update(spaceRoles)
        .set({ permissions: ["agents:run", ...read] })
        .where(eq(spaceRoles.id, role.id));
      const ids = Object.values(BY_TYPE);
      const reached = (await reachesHereFor(ids, [personal])).get(personal);
      return ids.filter((id) => reached?.has(id));
    };

    expect(await derivedWith([])).toEqual([]);
    expect(await derivedWith(["agents:read"])).toEqual([BY_TYPE.agent]);
    expect(await derivedWith(["skills:read"])).toEqual([BY_TYPE.skill]);
    expect(await derivedWith(["integrations:read"])).toEqual([BY_TYPE.integration]);
  });

  it("lets the owner switch the derived package off at home", async () => {
    await seedSpaceMember({ spaceId: team, userId: owner, presetRole: "operator" });
    await seedSpacePackage(team, ID);
    const decision = { enabled: false, placedByOffer: true };
    await seedSpacePackage(personal, ID, decision);
    expect(await ask(decision)).toEqual({ ...reached, sqlActive: false, tsActive: false });
  });

  it("leaves a decision row in an unreached personal space inert: not placed, not active", async () => {
    const decision = { enabled: true, placedByOffer: true };
    await seedSpacePackage(personal, ID, decision);
    expect(await ask(decision)).toEqual(unreached);

    // The owner joins the team again: the decision stands.
    await seedSpaceMember({ spaceId: team, userId: owner, presetRole: "operator" });
    await seedSpacePackage(team, ID);
    expect(await ask(decision)).toEqual(reached);
  });
});
