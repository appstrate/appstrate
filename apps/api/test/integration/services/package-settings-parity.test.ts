// SPDX-License-Identifier: Apache-2.0

/**
 * ONE definition of "the settings in force", stated twice (`services/package-settings.ts`):
 * `effectiveSettingsSql` / `userConnectionsBlocked` for queries, `resolvePackageSettings` for
 * callers holding both rows. Every pairing of a space row and an organization row below must get
 * the same answer from both.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { orgPackageSettings, packages, spacePackages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { placementRowJoin } from "../../../src/services/package-placement.ts";
import {
  effectiveSettingsSql,
  orgSettingsJoin,
  readPackageSettingLayers,
  resolvePackageSettings,
  userConnectionsBlocked,
} from "../../../src/services/package-settings.ts";

getTestApp();

const PKG = "@parity/settings";

const SPACE_ROWS = [
  { label: "no space row", row: null },
  { label: "an empty space row", row: {} },
  {
    label: "a space row naming a model",
    row: { modelId: "m-space", generationConfig: { temperature: 0.1 }, blockUserConnections: true },
  },
  {
    label: "a space row naming the empty model",
    row: { modelId: "", generationConfig: { temperature: 0.3 } },
  },
  {
    label: "a space row with generation, proxy and size but no model",
    row: { generationConfig: { temperature: 0.2 }, proxyId: "p-space", runSize: "l" as const },
  },
] as const;

const ORG_ROWS = [
  { label: "no org row", row: null },
  { label: "an empty org row", row: {} },
  {
    label: "an org row naming a model",
    row: {
      modelId: "m-org",
      generationConfig: { temperature: 0.8 },
      proxyId: "p-org",
      runSize: "s" as const,
      blockUserConnections: true,
    },
  },
  { label: "an org row with generation only", row: { generationConfig: { temperature: 0.9 } } },
] as const;

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
  await seedPackage({ id: PKG, orgId: ctx.orgId, type: "agent" });
});

async function sqlSettings(spaceId: string) {
  const [row] = await db
    .select({
      ...effectiveSettingsSql,
      blockedPredicate: userConnectionsBlocked(spaceId, packages.id),
    })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaceId))
    .leftJoin(orgPackageSettings, orgSettingsJoin(packages.id, ctx.orgId))
    .where(eq(packages.id, PKG));
  return row!;
}

describe("effectiveSettingsSql and resolvePackageSettings agree", () => {
  for (const space of SPACE_ROWS) {
    for (const org of ORG_ROWS) {
      it(`${space.label} / ${org.label}`, async () => {
        const spaceId = ctx.defaultSpaceId;
        if (space.row) await seedSpacePackage(spaceId, PKG, space.row);
        if (org.row) {
          await db
            .insert(orgPackageSettings)
            .values({ orgId: ctx.orgId, packageId: PKG, ...org.row });
        }

        const layers = await readPackageSettingLayers({ orgId: ctx.orgId, spaceId }, PKG);
        expect(layers.space === null).toBe(space.row === null);
        expect(layers.organization === null).toBe(org.row === null);
        const fromTs = resolvePackageSettings(layers.space, layers.organization);
        const fromSql = await sqlSettings(spaceId);

        expect(fromSql.modelId).toBe(fromTs.modelId);
        expect(fromSql.generationConfig).toEqual(fromTs.generationConfig);
        expect(fromSql.proxyId).toBe(fromTs.proxyId);
        expect(fromSql.runSize).toBe(fromTs.runSize);
        expect(fromSql.blockUserConnections).toBe(fromTs.blockUserConnections);
        expect(fromSql.blockedPredicate).toBe(fromTs.blockUserConnections);
      });
    }
  }

  it("reads another organization's row as no row", async () => {
    const other = await createTestContext({ orgSlug: "other" });
    await db
      .insert(orgPackageSettings)
      .values({ orgId: other.orgId, packageId: PKG, blockUserConnections: true });
    const fromSql = await sqlSettings(ctx.defaultSpaceId);
    expect(fromSql.blockUserConnections).toBe(false);
    expect(fromSql.blockedPredicate).toBe(false);
    const [row] = await db
      .select()
      .from(orgPackageSettings)
      .where(and(eq(orgPackageSettings.orgId, other.orgId), eq(orgPackageSettings.packageId, PKG)));
    expect(row?.blockUserConnections).toBe(true);
  });
});
