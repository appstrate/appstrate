// SPDX-License-Identifier: Apache-2.0

/**
 * Pairing-flow HTTP routes (POST/GET/DELETE /api/model-providers-oauth/pairing).
 *
 * The wrong-org reads/deletes return 404/204 (not 403) so a holder of an
 * arbitrary `pair_*` id cannot enumerate pairings belonging to other
 * tenants. This is a security invariant — adjust with care.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { modelConfigs, modelProviderPairings } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { seedModelConfigFor } from "../../helpers/seed.ts";

const app = getTestApp();

describe("POST /api/model-providers-oauth/pairing", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
  });

  it("returns 201 with a token + ready-to-paste npx command", async () => {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "test-oauth" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      token: string;
      command: string;
      expiresAt: string;
    };
    expect(body.id).toMatch(/^pair_[A-Za-z0-9_-]+$/);
    expect(body.token).toMatch(/^appp_/);
    expect(body.command).toBe(`npx @appstrate/connect-helper@0.3.x ${body.token}`);
    // Date string must parse to a future timestamp.
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses a member's pairing with 409 model_config_required when no configuration exists", async () => {
    const member = await memberContext(ctx, "member");
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(member, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "test-oauth", owner_type: "user" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "model_config_required" });
    const configs = await db.select().from(modelConfigs).where(eq(modelConfigs.orgId, ctx.orgId));
    expect(configs).toHaveLength(0);
  });

  describe("with config_id", () => {
    const mint = (body: Record<string, unknown>) =>
      app.request("/api/model-providers-oauth/pairing", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });

    it("records the named configuration on the pairing, where its redeem lands", async () => {
      const configId = await seedModelConfigFor(ctx.orgId, "openai");
      const res = await mint({ providerId: "test-oauth", config_id: configId });
      expect(res.status, await res.clone().text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const [row] = await db
        .select({ configId: modelProviderPairings.configId })
        .from(modelProviderPairings)
        .where(eq(modelProviderPairings.id, id));
      expect(row!.configId).toBe(configId);
    });

    it("refuses another organization's configuration, one beside credentialId, and one the provider does not fit", async () => {
      const foreign = await createTestContext({ orgSlug: "pairing-foreign" });
      const theirs = await seedModelConfigFor(foreign.orgId, "openai");
      expect((await mint({ providerId: "test-oauth", config_id: theirs })).status).toBe(404);

      // config_id names a new connection's configuration.
      const configId = await seedModelConfigFor(ctx.orgId, "openai");
      await expectRejectedField(
        await mint({
          providerId: "test-oauth",
          config_id: configId,
          credentialId: crypto.randomUUID(),
        }),
        "config_id",
      );

      const gateway = await seedModelConfigFor(
        ctx.orgId,
        "openai-compatible",
        "https://gateway.example.test/v1",
      );
      const mismatch = await mint({ providerId: "test-oauth", config_id: gateway });
      expect(mismatch.status).toBe(400);
      expect(await mismatch.json()).toMatchObject({
        code: "connection_provider_mismatch",
        param: "config_id",
      });
    });
  });

  it("returns 401 without auth", async () => {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "test-oauth" }),
    });
    expect(res.status).toBe(401);
  });

  it("keeps the carve-out names `providerId` / `credentialId`: `provider_id` and `credential_id` are 400", async () => {
    for (const [field, body] of [
      ["provider_id", { provider_id: "test-oauth" }],
      [
        "credential_id",
        { providerId: "test-oauth", credential_id: "00000000-0000-4000-8000-000000000000" },
      ],
    ] as const) {
      const res = await app.request("/api/model-providers-oauth/pairing", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });
      await expectRejectedField(res, field);
    }
  });

  it("returns 400 when providerId fails the regex", async () => {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "Bad!Id" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 for an unknown registered providerId", async () => {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "nonexistent-provider" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /api/model-providers-oauth/pairing/:id", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
  });

  async function mint(): Promise<string> {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "test-oauth" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    return body.id;
  }

  it("returns status=pending for a freshly minted pairing", async () => {
    const id = await mint();
    const res = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; consumed_at: string | null };
    expect(body.status).toBe("pending");
    expect(body.consumed_at).toBeNull();
  });

  it("returns 404 when the pairing belongs to a different org (no enumeration)", async () => {
    const id = await mint();
    const otherCtx = await createTestContext({ orgSlug: "other-org" });
    const res = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      headers: authHeaders(otherCtx),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 on malformed id (regex mismatch)", async () => {
    const res = await app.request("/api/model-providers-oauth/pairing/not-a-pair-id", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/model-providers-oauth/pairing/:id", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
  });

  async function mint(): Promise<string> {
    const res = await app.request("/api/model-providers-oauth/pairing", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ providerId: "test-oauth" }),
    });
    const body = (await res.json()) as { id: string };
    return body.id;
  }

  it("returns 204 and removes the row", async () => {
    const id = await mint();
    const del = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);

    const get = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      headers: authHeaders(ctx),
    });
    expect(get.status).toBe(404);
  });

  it("is idempotent — second DELETE still returns 204", async () => {
    const id = await mint();
    const first = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(first.status).toBe(204);
    const second = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(second.status).toBe(204);
  });

  it("wrong-org DELETE returns 204 (silent no-op, no enumeration)", async () => {
    const id = await mint();
    const otherCtx = await createTestContext({ orgSlug: "other-org-del" });
    const del = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      method: "DELETE",
      headers: authHeaders(otherCtx),
    });
    expect(del.status).toBe(204);

    // The original pairing is still there for the rightful owner.
    const get = await app.request(`/api/model-providers-oauth/pairing/${id}`, {
      headers: authHeaders(ctx),
    });
    expect(get.status).toBe(200);
  });
});
