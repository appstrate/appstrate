// SPDX-License-Identifier: Apache-2.0

/**
 * ONE definition of the effective package settings, stated twice — and the two
 * must agree. `services/package-settings.ts` carries the rule in memory
 * (`effectivePackageSettings`, what the reader and the run doors consume) and in
 * SQL (`effectiveModelIdSql`, `userConnectionsBlocked`, what the usage counts
 * and the connection gates project). A drift is a model the pins count differ
 * from the one a run launches with, or a connection the gate lets through that
 * the integration page shows as blocked.
 *
 * Every cell: a space row absent / present, a setting unset / set at each level.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { orgPackageSettings, packages, spacePackages, spaces } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedOrgPackageSettings,
  seedPackage,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { placementRowJoin } from "../../../src/services/package-placement.ts";
import {
  effectiveModelIdSql,
  effectivePackageSettings,
  orgSettingsJoin,
  userConnectionsBlocked,
} from "../../../src/services/package-settings.ts";

getTestApp();

let ctx: TestContext;
const PACKAGE_ID = "@parity/settings";

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
  await seedPackage({ id: PACKAGE_ID, orgId: ctx.orgId, type: "integration" });
});

/** `undefined`: no row at that level; otherwise the row's value. */
const MODEL_STATES = [
  { label: "no row", row: undefined },
  { label: "row, no model", row: null },
  { label: "row, a model", row: "m-value" },
] as const;

const BLOCK_STATES = [
  { label: "no row", row: undefined },
  { label: "row, not blocked", row: false },
  { label: "row, blocked", row: true },
] as const;

async function sqlModel(): Promise<string | null> {
  const [hit] = await db
    .select({ modelId: effectiveModelIdSql() })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, ctx.defaultSpaceId))
    .leftJoin(orgPackageSettings, orgSettingsJoin(packages.id, ctx.orgId))
    .where(eq(packages.id, PACKAGE_ID));
  return hit!.modelId;
}

/** Both positions drizzle renders differently: a WHERE predicate and a select field. */
async function sqlBlocked(): Promise<[boolean, boolean]> {
  const inWhere = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.id, ctx.defaultSpaceId),
        userConnectionsBlocked(ctx.defaultSpaceId, PACKAGE_ID),
      ),
    );
  const [asField] = await db
    .select({ blocked: sql<boolean>`${userConnectionsBlocked(ctx.defaultSpaceId, packages.id)}` })
    .from(packages)
    .where(eq(packages.id, PACKAGE_ID));
  return [inWhere.length > 0, asField!.blocked];
}

describe("the SQL mirror and the in-memory twin answer the same, cell for cell", () => {
  for (const org of MODEL_STATES) {
    for (const space of MODEL_STATES) {
      it(`model: organization ${org.label} / space ${space.label}`, async () => {
        if (org.row !== undefined) {
          await seedOrgPackageSettings(ctx.orgId, PACKAGE_ID, { modelId: org.row });
        }
        if (space.row !== undefined) {
          await seedSpacePackage(ctx.defaultSpaceId, PACKAGE_ID, { modelId: space.row });
        }
        const fromSql = await sqlModel();
        const fromTs = effectivePackageSettings(
          org.row === undefined ? null : { ...emptyRow, modelId: org.row },
          space.row === undefined ? null : { ...emptyRow, modelId: space.row },
        ).modelId;
        expect(fromTs).toBe(fromSql);
        expect(fromSql).toBe(space.row ?? org.row ?? null);
      });
    }
  }

  for (const org of BLOCK_STATES) {
    for (const space of BLOCK_STATES) {
      it(`block: organization ${org.label} / space ${space.label}`, async () => {
        if (org.row !== undefined) {
          await seedOrgPackageSettings(ctx.orgId, PACKAGE_ID, { blockUserConnections: org.row });
        }
        if (space.row !== undefined) {
          await seedSpacePackage(ctx.defaultSpaceId, PACKAGE_ID, {
            blockUserConnections: space.row,
          });
        }
        const [inWhere, asField] = await sqlBlocked();
        const fromTs = effectivePackageSettings(
          org.row === undefined ? null : { ...emptyRow, blockUserConnections: org.row },
          space.row === undefined ? null : { ...emptyRow, blockUserConnections: space.row },
        ).blockUserConnections;
        expect(inWhere).toBe(fromTs);
        expect(asField).toBe(fromTs);
        expect(fromTs).toBe(org.row === true || space.row === true);
      });
    }
  }

  it("another organization's row decides nothing", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    await seedOrgPackageSettings(other.orgId, PACKAGE_ID, {
      modelId: "m-other",
      blockUserConnections: true,
    });
    expect(await sqlModel()).toBeNull();
    expect(await sqlBlocked()).toEqual([false, false]);
  });

  it("a row of another space decides nothing for this one", async () => {
    await seedSpacePackage(ctx.defaultSpaceId, PACKAGE_ID, {});
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    await seedSpacePackage(elsewhere.id, PACKAGE_ID, {
      modelId: "m-else",
      blockUserConnections: true,
    });
    expect(await sqlModel()).toBeNull();
    expect(await sqlBlocked()).toEqual([false, false]);
  });
});

const emptyRow = {
  modelId: null,
  generationConfig: null,
  proxyId: null,
  inputSettings: { values: {}, locked: [] },
  blockUserConnections: false,
};
