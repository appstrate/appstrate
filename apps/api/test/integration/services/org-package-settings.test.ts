// SPDX-License-Identifier: Apache-2.0

/** The writer and reader of the organization's package settings row. */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import {
  getOrgPackageSettings,
  updateOrgPackageSettings,
} from "../../../src/services/org-package-settings.ts";

getTestApp();

const PACKAGE_ID = "@writerorg/agent";

describe("updateOrgPackageSettings / getOrgPackageSettings", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "writerorg" });
    await seedPackage({ id: PACKAGE_ID, orgId: ctx.orgId });
  });

  it("reads defaults before any write", async () => {
    expect(await getOrgPackageSettings(ctx.orgId, PACKAGE_ID)).toEqual({
      modelId: null,
      generationConfig: null,
      proxyId: null,
      values: {},
      locked: [],
      blockUserConnections: false,
    });
  });

  it("accepts a system package", async () => {
    await seedPackage({ id: "@appstrate/shipped", orgId: null, source: "system" });

    await db.transaction((tx) =>
      updateOrgPackageSettings(tx, ctx.orgId, "@appstrate/shipped", { proxyId: "none" }),
    );

    expect((await getOrgPackageSettings(ctx.orgId, "@appstrate/shipped")).proxyId).toBe("none");
  });

  it("stores input values with no locks", async () => {
    await db.transaction((tx) =>
      updateOrgPackageSettings(tx, ctx.orgId, PACKAGE_ID, { inputValues: { folder: "inbox" } }),
    );

    const stored = await getOrgPackageSettings(ctx.orgId, PACKAGE_ID);
    expect(stored.values).toEqual({ folder: "inbox" });
    expect(stored.locked).toEqual([]);
  });

  it("refuses input values over the column's cap", async () => {
    await expect(
      db.transaction((tx) =>
        updateOrgPackageSettings(tx, ctx.orgId, PACKAGE_ID, {
          inputValues: { note: "x".repeat(17 * 1024) },
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
