// SPDX-License-Identifier: Apache-2.0

/** The writer and reader of the organization's package settings row. */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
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

  it("upserts, leaves an undefined setting as stored and clears a null one", async () => {
    await updateOrgPackageSettings(ctx.orgId, PACKAGE_ID, {
      modelId: "m1",
      proxyId: "none",
      generationConfig: { temperature: 0.3 },
      inputSettings: { values: { a: 1 }, locked: ["a"] },
      blockUserConnections: true,
    });
    await updateOrgPackageSettings(ctx.orgId, PACKAGE_ID, { modelId: "m2" });

    expect(await getOrgPackageSettings(ctx.orgId, PACKAGE_ID)).toEqual({
      modelId: "m2",
      generationConfig: { temperature: 0.3 },
      proxyId: "none",
      values: { a: 1 },
      locked: ["a"],
      blockUserConnections: true,
    });

    await updateOrgPackageSettings(ctx.orgId, PACKAGE_ID, { modelId: null, proxyId: null });
    expect(await getOrgPackageSettings(ctx.orgId, PACKAGE_ID)).toMatchObject({
      modelId: null,
      proxyId: null,
      locked: ["a"],
    });
  });

  it("refuses a package of another organization with an opaque 404", async () => {
    const other = await createTestContext({ orgSlug: "otherwriterorg" });
    await seedPackage({ id: "@otherwriterorg/agent", orgId: other.orgId });

    await expect(
      updateOrgPackageSettings(ctx.orgId, "@otherwriterorg/agent", { modelId: "m1" }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await getOrgPackageSettings(ctx.orgId, "@otherwriterorg/agent")).toMatchObject({
      modelId: null,
    });
  });

  it("accepts a system package", async () => {
    await seedPackage({ id: "@appstrate/shipped", orgId: null, source: "system" });

    await updateOrgPackageSettings(ctx.orgId, "@appstrate/shipped", { proxyId: "none" });

    expect((await getOrgPackageSettings(ctx.orgId, "@appstrate/shipped")).proxyId).toBe("none");
  });

  it("refuses input settings over the column's cap or shape", async () => {
    await expect(
      updateOrgPackageSettings(ctx.orgId, PACKAGE_ID, {
        inputSettings: { values: {}, locked: "nope" as unknown as string[] },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
