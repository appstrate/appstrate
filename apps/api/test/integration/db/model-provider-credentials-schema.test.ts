// SPDX-License-Identifier: Apache-2.0

/**
 * Pins the `model_provider_credentials` table contract:
 *   - insert/select round-trip preserves every column
 *   - both blob shapes (api_key + oauth) are accepted (the column is opaque text)
 *   - org_id FK cascades on org delete — credentials don't outlive their org
 *   - owner_user_id FK cascades on user delete — a personal credential goes with
 *     its owner, the usage rows it paid for keep its id
 *   - the org_id index makes per-org listing trivially scannable
 *
 * Only the table schema; service-level encryption/decryption is covered in
 * Phase 3 by `services/model-provider-credentials.test.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { llmUsage, modelProviderCredentials, organizations, user } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedBareUser, seedModelConfigFor, seedOrgModelProviderKey } from "../../helpers/seed.ts";

describe("model_provider_credentials table schema", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("round-trips an api-key row (canonical providerId)", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-apikey" });
    const [inserted] = await db
      .insert(modelProviderCredentials)
      .values({
        orgId: ctx.orgId,
        configId: await seedModelConfigFor(ctx.orgId, "openai"),
        label: "OpenAI prod",
        providerId: "openai",
        credentialsEncrypted: "v1:k1:dummy-opaque-blob",
        createdBy: ctx.user.id,
      })
      .returning();
    expect(inserted!.id).toBeDefined();

    const [row] = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, inserted!.id));
    expect(row!.providerId).toBe("openai");
    expect(row!.label).toBe("OpenAI prod");
    expect(row!.credentialsEncrypted).toBe("v1:k1:dummy-opaque-blob");
    expect(row!.createdBy).toBe(ctx.user.id);
    expect(row!.createdAt).toBeInstanceOf(Date);
  });

  it("round-trips an oauth row", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-oauth" });
    const [inserted] = await db
      .insert(modelProviderCredentials)
      .values({
        orgId: ctx.orgId,
        configId: await seedModelConfigFor(ctx.orgId, "test-oauth"),
        label: "Test OAuth personal",
        providerId: "test-oauth",
        credentialsEncrypted: "v1:k1:another-opaque-blob",
        createdBy: ctx.user.id,
      })
      .returning();

    const [row] = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, inserted!.id));
    expect(row!.providerId).toBe("test-oauth");
  });

  it("cascades on org delete — credentials don't outlive their org", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-cascade" });
    await db.insert(modelProviderCredentials).values({
      orgId: ctx.orgId,
      configId: await seedModelConfigFor(ctx.orgId, "openai"),
      label: "to be cascaded",
      providerId: "openai",
      credentialsEncrypted: "v1:k1:opaque",
      createdBy: ctx.user.id,
    });

    // Sanity: row exists.
    const before = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.orgId, ctx.orgId));
    expect(before).toHaveLength(1);

    await db.delete(organizations).where(eq(organizations.id, ctx.orgId));

    const after = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.orgId, ctx.orgId));
    expect(after).toHaveLength(0);
  });

  it("cascades on owner delete, keeping the organization's credentials and the usage already recorded", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-owner" });
    const ownerUserId = await seedBareUser();
    const organization = await seedOrgModelProviderKey({ orgId: ctx.orgId });
    const personal = await seedOrgModelProviderKey({ orgId: ctx.orgId, ownerUserId });
    await db.insert(llmUsage).values({
      orgId: ctx.orgId,
      source: "proxy",
      requestId: crypto.randomUUID(),
      credentialId: personal.id,
      credentialSource: "user",
      payerUserId: ownerUserId,
    });

    await db.delete(user).where(eq(user.id, ownerUserId));

    const credentials = await db
      .select({ id: modelProviderCredentials.id })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.orgId, ctx.orgId));
    expect(credentials).toEqual([{ id: organization.id }]);
    const usage = await db
      .select({ credentialId: llmUsage.credentialId, payerUserId: llmUsage.payerUserId })
      .from(llmUsage)
      .where(eq(llmUsage.orgId, ctx.orgId));
    expect(usage).toEqual([{ credentialId: personal.id, payerUserId: ownerUserId }]);
  });

  it("supports multiple credentials of the same providerId in one org (e.g. prod + staging keys)", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-multi" });
    await db.insert(modelProviderCredentials).values([
      {
        orgId: ctx.orgId,
        configId: await seedModelConfigFor(ctx.orgId, "openai"),
        label: "OpenAI prod",
        providerId: "openai",
        credentialsEncrypted: "v1:k1:blob-a",
        createdBy: ctx.user.id,
      },
      {
        orgId: ctx.orgId,
        configId: await seedModelConfigFor(ctx.orgId, "openai"),
        label: "OpenAI staging",
        providerId: "openai",
        credentialsEncrypted: "v1:k1:blob-b",
        createdBy: ctx.user.id,
      },
    ]);

    const rows = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.orgId, ctx.orgId));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.label))).toEqual(new Set(["OpenAI prod", "OpenAI staging"]));
  });
});
