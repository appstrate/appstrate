// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { profiles } from "@appstrate/db/schema";
import { buildModuleInitContext } from "../../../src/lib/modules/registry.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";

/**
 * `ctx.getOrgName` is the DI seam modules (e.g. @appstrate/module-billing) use to label
 * org-scoped emails with the organization concerned. It must resolve the real
 * display name and return null — never a placeholder — for a missing org.
 */
describe("ModuleInitContext.getOrgName", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("resolves the organization display name", async () => {
    const { orgId } = await createTestContext({ orgName: "Acme Corp" });

    const ctx = buildModuleInitContext();
    expect(await ctx.getOrgName(orgId)).toBe("Acme Corp");
  });

  it("returns null for an unknown org id", async () => {
    const ctx = buildModuleInitContext();
    expect(await ctx.getOrgName(crypto.randomUUID())).toBeNull();
  });
});

/** `ctx.getAccountLocale` decides the language of a module's email (module-billing's). */
describe("ModuleInitContext.getAccountLocale", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("reads the account's language, whatever the case of the address", async () => {
    const { user } = await createTestContext({ email: "reader@test.dev" });
    const { getAccountLocale } = buildModuleInitContext();
    await db.update(profiles).set({ language: "en" }).where(eq(profiles.id, user.id));
    expect(await getAccountLocale("Reader@Test.dev")).toBe("en");
    await db.update(profiles).set({ language: "fr" }).where(eq(profiles.id, user.id));
    expect(await getAccountLocale("reader@test.dev")).toBe("fr");
  });

  it("answers fr for an address no account holds", async () => {
    expect(await buildModuleInitContext().getAccountLocale("nobody@test.dev")).toBe("fr");
  });
});
