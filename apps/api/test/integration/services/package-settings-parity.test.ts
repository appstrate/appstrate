// SPDX-License-Identifier: Apache-2.0

/**
 * ONE definition of "the model in force", stated twice (`services/package-settings.ts`):
 * `modelInForceSql` for queries, `resolvePackageSettings` for callers holding both rows. Every
 * pairing of a space row and an organization row below must get the same answer from both. The
 * block is stated once, in SQL (`userConnectionsBlocked`): each level's holds unless lifted.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { orgPackageSettings, packages, spacePackages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { placementRowJoin } from "../../../src/services/package-activation.ts";
import {
  modelInForceSql,
  NO_BLOCK_LIFTS,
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
      modelId: modelInForceSql,
      blockedPredicate: userConnectionsBlocked(spaceId, packages.id),
      spaceLifted: userConnectionsBlocked(spaceId, packages.id, {
        ...NO_BLOCK_LIFTS,
        space: true,
      }),
      organizationLifted: userConnectionsBlocked(spaceId, packages.id, {
        ...NO_BLOCK_LIFTS,
        organization: true,
      }),
      bothLifted: userConnectionsBlocked(spaceId, packages.id, {
        space: true,
        organization: true,
      }),
    })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaceId))
    .leftJoin(orgPackageSettings, orgSettingsJoin(packages.id, ctx.orgId))
    .where(eq(packages.id, PKG));
  return row!;
}

describe("modelInForceSql and resolvePackageSettings agree", () => {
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
        expect(fromSql.blockedPredicate).toBe(
          (layers.space?.blockUserConnections || layers.organization?.blockUserConnections) ??
            false,
        );
        expect(fromSql.spaceLifted).toBe(layers.organization?.blockUserConnections ?? false);
        expect(fromSql.organizationLifted).toBe(layers.space?.blockUserConnections ?? false);
        expect(fromSql.bothLifted).toBe(false);
      });
    }
  }

  it("reads another organization's row as no row", async () => {
    const other = await createTestContext({ orgSlug: "other" });
    await db
      .insert(orgPackageSettings)
      .values({ orgId: other.orgId, packageId: PKG, blockUserConnections: true });
    const [row] = await db
      .select({ blockUserConnections: orgPackageSettings.blockUserConnections })
      .from(orgPackageSettings)
      .where(and(eq(orgPackageSettings.orgId, other.orgId), eq(orgPackageSettings.packageId, PKG)));
    expect(row?.blockUserConnections).toBe(true);
    const fromSql = await sqlSettings(ctx.defaultSpaceId);
    expect(fromSql.blockedPredicate).toBe(false);
  });
});
