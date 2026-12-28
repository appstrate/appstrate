// SPDX-License-Identifier: Apache-2.0

/**
 * Pins the `services/model-provider-credentials` contract:
 *   - api_key blobs round-trip through encrypt → DB → decrypt
 *   - oauth blobs round-trip with all optional fields preserved
 *   - the `apiKey` plaintext is never stored as plaintext
 *   - the public list shape never carries plaintext
 *   - cross-org reads/updates/deletes are scoped — org A cannot touch org B
 *   - `loadInferenceCredentials` overlays the registry config
 *     (apiShape, defaultBaseUrl)
 *   - `loadInferenceCredentials` takes the endpoint from the configuration's
 *     `base_url`, for a gateway only (`baseUrlOverridable: true`)
 *   - rotating an api_key re-encrypts and the old blob stops decrypting
 *   - rotating apiKey on an oauth row throws — the OAuth refresh path is
 *     a separate API surface
 *   - `updateOAuthCredentialTokens` writes fresh tokens, preserves email/etc.
 *   - `markCredentialNeedsReconnection` flips the OAuth blob flag
 *   - upstream rejections of an api key flag it within a window; rotation clears it
 *
 * The service is dormant in production at the time of writing this file —
 * Phase 4 wires it into the OAuth flow and Phase 6 wires it into the routes.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db } from "@appstrate/db/client";
import {
  modelConfigs,
  modelProviderCredentials,
  type ModelConfigProvidedBy,
} from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { getEnv } from "@appstrate/env";
import { truncateAll } from "../../helpers/db.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  createTestContext,
  type TestContext,
  createTestUser,
  createTestOrg,
  memberContext,
} from "../../helpers/auth.ts";
import type { ModelProviderCredentialAction } from "@appstrate/shared-types";
import { ApiError } from "../../../src/lib/errors.ts";
import { configProviderOf } from "../../../src/services/model-providers/credential-chain.ts";
import { forceModelConfigSide, seedModelConfigFor } from "../../helpers/seed.ts";
import {
  assertCredentialEditable,
  credentialActions,
  mayProbeCredential,
  reconnectVerdict,
  createApiKeyCredential,
  createOAuthCredential,
  deleteModelProviderCredential,
  type ModelCredentialCaller,
  listOrgModelProviderCredentials,
  loadInferenceCredentials,
  markCredentialNeedsReconnection,
  reconnectOAuthCredential,
  clearModelCredentialRejections,
  recordModelCredentialRejection,
  updateModelProviderCredential,
  updateOAuthCredentialTokens,
} from "../../../src/services/model-providers/credentials.ts";
import {
  isSetAside,
  readQuotaSetAside,
  recordQuotaSetAside,
} from "../../../src/services/model-providers/quota-set-aside.ts";
import { importOAuthModelProviderConnection } from "../../../src/services/model-providers/oauth-flow.ts";
import { updateModelConfig } from "../../../src/services/model-configs.ts";
import {
  registerModelProvider,
  resetModelProviders,
} from "../../../src/services/model-providers/registry.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { corruptCredentialBlob, seedOrgModelProviderOAuth } from "../../helpers/seed.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";

/** An organization administrator of `orgId`: manages its organization credentials. */
const orgAdmin = (orgId: string) => ({
  orgId,
  userId: null,
  readsOrg: true,
  writesOrg: true,
  deletesOrg: true,
  connects: true,
  createsConfigs: true,
});

getTestApp(); // boots the model and provider registries

const PLAINTEXT = "sk-test-plaintext-do-not-leak-12345";

/** An org manager's view: every row of the org, and the right to change any of them. */
const adminCaller = (orgId: string): ModelCredentialCaller => ({
  orgId,
  userId: "org-admin",
  readsOrg: true,
  writesOrg: true,
  deletesOrg: true,
  connects: true,
  createsConfigs: true,
});

describe("model-provider-credentials service — api_key path", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("stores an opaque envelope, never the plaintext", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-apikey" });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "OpenAI prod",
      providerId: "openai",
      apiKey: PLAINTEXT,
    });

    const [row] = await db
      .select()
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));
    expect(row!.providerId).toBe("openai");
    expect(JSON.stringify(row)).not.toContain(PLAINTEXT);
    expect(row!.credentialsEncrypted).toMatch(/^v1:[^:]+:[A-Za-z0-9+/=]+$/);
  });

  it("loadInferenceCredentials overlays the registry config", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-load-apikey" });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Anthropic",
      providerId: "anthropic",
      apiKey: PLAINTEXT,
    });

    const creds = await loadInferenceCredentials(ctx.orgId, id);
    expect(creds).not.toBeNull();
    expect(creds!.providerId).toBe("anthropic");
    expect(creds!.apiShape).toBe("anthropic-messages");
    expect(creds!.baseUrl).toBe("https://api.anthropic.com");
    expect(creds!.apiKey).toBe(PLAINTEXT);
    expect(creds!.accountId).toBeUndefined();
  });

  it("rejects an unknown providerId at create time", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-unknown" });
    await expect(
      createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "x",
        providerId: "@unknown/provider",
        apiKey: "x",
      }),
    ).rejects.toThrow(/Unknown providerId/);
  });

  it("rejects createApiKeyCredential for an OAuth provider", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-mismatch" });
    await expect(
      createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "x",
        providerId: "test-oauth",
        apiKey: "x",
      }),
    ).rejects.toThrow(/requires OAuth/);
  });

  it("serves a gateway connection at its configuration's endpoint, a fixed one at the provider's", async () => {
    // The endpoint is the configuration's (`model_configs.base_url`), never the connection's.
    resetModelProviders();
    registerModelProvider({
      providerId: "openai",
      displayName: "OpenAI",
      iconUrl: "openai",
      description: "",
      docsUrl: "",
      apiShape: "openai-responses",
      defaultBaseUrl: "https://api.openai.com/v1",
      baseUrlOverridable: false,
      authMode: "api_key",
      featuredModels: [],
    });
    registerModelProvider({
      providerId: "openai-compatible",
      displayName: "OpenAI-compatible",
      iconUrl: "openai",
      description: "",
      docsUrl: "",
      apiShape: "openai-completions",
      defaultBaseUrl: "http://localhost:11434",
      baseUrlOverridable: true,
      authMode: "api_key",
      featuredModels: [],
    });
    try {
      const ctx = await createTestContext({ orgSlug: "mpc-svc-override" });
      const gatewayConfig = await seedModelConfigFor(
        ctx.orgId,
        "openai-compatible",
        "http://localhost:11435",
      );
      const { id: compatId } = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "Local Ollama",
        providerId: "openai-compatible",
        apiKey: "ollama-fake-key",
        configId: gatewayConfig,
      });
      const compatLoad = await loadInferenceCredentials(ctx.orgId, compatId);
      expect(compatLoad!.baseUrl).toBe("http://localhost:11435");

      const { id: openaiId } = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "OpenAI",
        providerId: "openai",
        apiKey: "sk-foo",
      });
      const openaiLoad = await loadInferenceCredentials(ctx.orgId, openaiId);
      expect(openaiLoad!.baseUrl).toBe("https://api.openai.com/v1");
    } finally {
      seedTestModelProviders();
    }
  });

  it("listModelProviderCredentials never exposes plaintext", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-list" });
    await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "OpenAI",
      providerId: "openai",
      apiKey: PLAINTEXT,
    });

    const list = (await listOrgModelProviderCredentials(adminCaller(ctx.orgId))).filter(
      (k) => k.source === "custom",
    );
    expect(list).toHaveLength(1);
    const serialized = JSON.stringify(list[0]);
    expect(serialized).not.toContain(PLAINTEXT);
    expect(serialized).not.toContain("apiKey");
    expect(serialized).not.toContain("credentialsEncrypted");
  });

  it("rotation: updating apiKey re-encrypts; old plaintext stops decrypting", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-rotate" });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "rot",
      providerId: "openai",
      apiKey: "old-secret",
    });
    const [before] = await db
      .select({ blob: modelProviderCredentials.credentialsEncrypted })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));

    await updateModelProviderCredential(orgAdmin(ctx.orgId), id, { apiKey: "new-secret" });

    const [after] = await db
      .select({ blob: modelProviderCredentials.credentialsEncrypted })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));
    expect(after!.blob).not.toBe(before!.blob);
    const creds = await loadInferenceCredentials(ctx.orgId, id);
    expect(creds!.apiKey).toBe("new-secret");
  });

  it("metadata-only update leaves the encrypted blob untouched", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-meta" });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "meta",
      providerId: "openai",
      apiKey: "stable-secret",
    });
    const [before] = await db
      .select({ blob: modelProviderCredentials.credentialsEncrypted })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));

    await updateModelProviderCredential(orgAdmin(ctx.orgId), id, { label: "renamed" });

    const [after] = await db
      .select({
        blob: modelProviderCredentials.credentialsEncrypted,
        label: modelProviderCredentials.label,
      })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));
    expect(after!.blob).toBe(before!.blob);
    expect(after!.label).toBe("renamed");
  });

  it("cross-org isolation — load returns null, update and delete are refused", async () => {
    const ctxA = await createTestContext({ orgSlug: "mpc-svc-iso-a" });
    const ctxB = await createTestContext({ orgSlug: "mpc-svc-iso-b" });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctxA.orgId,
      userId: ctxA.user.id,
      ownerUserId: null,
      label: "a",
      providerId: "openai",
      apiKey: "secret-a",
    });

    expect(await loadInferenceCredentials(ctxB.orgId, id)).toBeNull();
    await expect(
      updateModelProviderCredential(orgAdmin(ctxB.orgId), id, { apiKey: "stolen" }),
    ).rejects.toMatchObject({ status: 404 });
    const own = await loadInferenceCredentials(ctxA.orgId, id);
    expect(own!.apiKey).toBe("secret-a");

    await expect(deleteModelProviderCredential(orgAdmin(ctxB.orgId), id)).rejects.toMatchObject({
      status: 404,
    });
    const stillOwn = await loadInferenceCredentials(ctxA.orgId, id);
    expect(stillOwn).not.toBeNull();
  });
});

describe("model-provider-credentials service — oauth path", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("createOAuthCredential round-trips every blob field", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-oauth-create" });
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "Test OAuth personal",
      providerId: "test-oauth",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: 1_700_000_000_000,
      accountId: "acct-abc",
      email: "user@example.test",
    });

    const creds = await loadInferenceCredentials(ctx.orgId, id);
    expect(creds!.providerId).toBe("test-oauth");
    expect(creds!.apiShape).toBe("openai-responses");
    expect(creds!.baseUrl).toBe("https://example.test/v1");
    expect(creds!.apiKey).toBe("access-1");
    expect(creds!.accountId).toBe("acct-abc");
    expect(creds!.expiresAt).toBe(1_700_000_000_000);
  });

  it("rejects createOAuthCredential for an api-key provider", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-oauth-mismatch" });
    await expect(
      createOAuthCredential({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: ctx.user.id,
        label: "x",
        providerId: "openai",
        accessToken: "x",
        refreshToken: "y",
        expiresAt: null,
      }),
    ).rejects.toThrow(/api-key only/);
  });

  it("rejects rotating apiKey on an oauth row (the refresh path is separate)", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-oauth-rotate" });
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "test-oauth",
      providerId: "test-oauth",
      accessToken: "a",
      refreshToken: "r",
      expiresAt: null,
    });
    // A personal credential: its owner edits it.
    const error = await updateModelProviderCredential(
      { ...orgAdmin(ctx.orgId), userId: ctx.user.id },
      id,
      { apiKey: "intruder" },
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(400);
    expect((error as ApiError).code).toBe("invalid_request");
    expect((error as ApiError).param).toBe("api_key");
  });

  it("updateOAuthCredentialTokens writes fresh tokens and preserves email/account", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-oauth-refresh" });
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "test-oauth",
      providerId: "test-oauth",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: 1_000,
      email: "x@example.test",
    });

    await updateOAuthCredentialTokens(ctx.orgId, id, {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: 2_000_000,
    });

    const creds = await loadInferenceCredentials(ctx.orgId, id);
    expect(creds!.apiKey).toBe("new-access");
    expect(creds!.expiresAt).toBe(2_000_000);
    // email preserved (only surface in list, not in load), shown to the owner.
    const list = (
      await listOrgModelProviderCredentials({ ...adminCaller(ctx.orgId), userId: ctx.user.id })
    ).filter((k) => k.source === "custom");
    expect(list[0]!.oauth_email).toBe("x@example.test");
  });

  it("markCredentialNeedsReconnection flips the flag", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-mark" });
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "test-oauth",
      providerId: "test-oauth",
      accessToken: "a",
      refreshToken: "r",
      expiresAt: null,
    });

    await markCredentialNeedsReconnection(ctx.orgId, id, "refresh_token_revoked");
    // loadInferenceCredentials gates dead OAuth rows — null is the signal.
    expect(await loadInferenceCredentials(ctx.orgId, id)).toBeNull();
    // The list view surfaces the raw flag for UI affordances.
    const list = (await listOrgModelProviderCredentials(adminCaller(ctx.orgId))).filter(
      (k) => k.source === "custom",
    );
    expect(list[0]!.needs_reconnection).toBe(true);
  });
});

describe("model-provider-credentials service — the columns the refresh sweep reads", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  const columnsOf = async (id: string) =>
    (
      await db
        .select({
          flagged: modelProviderCredentials.needsReconnection,
          expiresAt: modelProviderCredentials.expiresAt,
          visitedAt: modelProviderCredentials.refreshCheckedAt,
        })
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.id, id))
    )[0]!;

  it("mirrors the flag on flip and clears it on reconnect", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-mirror" });
    const id = await seedOrgModelProviderOAuth({ orgId: ctx.orgId }).then((c) => c.id);
    expect((await columnsOf(id)).flagged).toBe(false);

    await markCredentialNeedsReconnection(ctx.orgId, id, "refresh_token_revoked");
    expect((await columnsOf(id)).flagged).toBe(true);

    const reconnected = await reconnectOAuthCredential({
      id,
      providerId: "test-oauth",
      orgId: ctx.orgId,
      userId: ctx.user.id,
      accessToken: "a2",
      refreshToken: "r2",
      expiresAt: Date.now() + 3_600_000,
    });
    expect(reconnected).toBe(true);
    expect((await columnsOf(id)).flagged).toBe(false);
  });

  it("create, token update and reconnect each stamp refresh_checked_at, and keep expires_at in step", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-stamp" });
    const clearVisit = () =>
      db
        .update(modelProviderCredentials)
        .set({ refreshCheckedAt: null })
        .where(eq(modelProviderCredentials.id, id));
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "stamped",
      providerId: "test-oauth",
      accessToken: "a",
      refreshToken: "r",
      expiresAt: 1_000_000,
    });
    expect(await columnsOf(id)).toMatchObject({ expiresAt: new Date(1_000_000) });
    expect((await columnsOf(id)).visitedAt).not.toBeNull();

    await clearVisit();
    await updateOAuthCredentialTokens(ctx.orgId, id, {
      accessToken: "a2",
      refreshToken: "r2",
      expiresAt: 2_000_000,
    });
    expect(await columnsOf(id)).toMatchObject({ expiresAt: new Date(2_000_000) });
    expect((await columnsOf(id)).visitedAt).not.toBeNull();

    await clearVisit();
    await reconnectOAuthCredential({
      id,
      providerId: "test-oauth",
      orgId: ctx.orgId,
      userId: ctx.user.id,
      accessToken: "a3",
      refreshToken: "r3",
      expiresAt: 3_000_000,
    });
    expect(await columnsOf(id)).toMatchObject({ expiresAt: new Date(3_000_000) });
    expect((await columnsOf(id)).visitedAt).not.toBeNull();
  });
});

describe("model-provider-credentials service — a connection set aside for its quota", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "mpc-quota" });
  });

  /** Whether `act` left the connection set aside. */
  async function staysSetAside(id: string, act: () => Promise<unknown>): Promise<boolean> {
    const ref = { orgId: ctx.orgId, credentialId: id };
    await recordQuotaSetAside(ref, "m", { until: Date.now() + 3_600_000, scope: "connection" });
    await act();
    return isSetAside(await readQuotaSetAside(ref), "m");
  }

  it("serves again once its key is replaced, it is resumed or it is deleted, not renamed or suspended", async () => {
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Key",
      providerId: "openai",
      apiKey: "sk-old",
    });
    const admin = orgAdmin(ctx.orgId);
    const after = (patch: Parameters<typeof updateModelProviderCredential>[2]) =>
      staysSetAside(id, () => updateModelProviderCredential(admin, id, patch));

    expect(await after({ label: "Renamed" })).toBe(true);
    // Not suspended: nothing is resumed.
    expect(await after({ label: "Renamed again", suspended: false })).toBe(true);
    expect(await after({ suspended: true })).toBe(true);
    expect(await after({ suspended: false })).toBe(false);
    expect(await after({ apiKey: "sk-new" })).toBe(false);
    expect(await staysSetAside(id, () => deleteModelProviderCredential(admin, id))).toBe(false);
  });

  it("serves again once a subscription is reconnected, not when its token is refreshed", async () => {
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "Subscription",
      providerId: "test-oauth",
      accessToken: "a1",
      refreshToken: "r1",
    });
    const tokens = { accessToken: "a2", refreshToken: "r2", expiresAt: Date.now() + 3_600_000 };

    expect(await staysSetAside(id, () => updateOAuthCredentialTokens(ctx.orgId, id, tokens))).toBe(
      true,
    );
    const reconnect = (providerId: string) =>
      staysSetAside(id, () =>
        reconnectOAuthCredential({
          id,
          providerId,
          orgId: ctx.orgId,
          userId: ctx.user.id,
          ...tokens,
        }),
      );
    // Refused: another provider's pairing changes nothing.
    expect(await reconnect("openai")).toBe(true);
    expect(await reconnect("test-oauth")).toBe(false);
  });
});

describe("model-provider-credentials service — upstream rejections of an api key", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  async function apiKeyCredential(slug: string) {
    const ctx = await createTestContext({ orgSlug: slug });
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "OpenAI",
      providerId: "openai",
      apiKey: PLAINTEXT,
    });
    return { orgId: ctx.orgId, id };
  }

  const flagged = async (orgId: string, id: string) =>
    (await listOrgModelProviderCredentials(adminCaller(orgId))).find((k) => k.id === id)!
      .needs_reconnection;

  it("flags the key at INTEGRATION_REFRESH_MAX_FAILURES rejections, and a rotation clears it", async () => {
    const { orgId, id } = await apiKeyCredential("mpc-reject-flag");
    for (let i = 0; i < 4; i++) await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    expect(await flagged(orgId, id)).toBe(false);
    expect(await loadInferenceCredentials(orgId, id)).not.toBeNull();

    await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    expect(await flagged(orgId, id)).toBe(true);
    expect(await loadInferenceCredentials(orgId, id)).toBeNull();

    await updateModelProviderCredential(orgAdmin(orgId), id, { apiKey: "sk-rotated" });
    expect(await flagged(orgId, id)).toBe(false);
    expect((await loadInferenceCredentials(orgId, id))!.apiKey).toBe("sk-rotated");
    const [row] = await db
      .select({ count: modelProviderCredentials.refreshFailureCount })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));
    expect(row!.count).toBe(0);
  });

  it("never flags a key the row no longer holds", async () => {
    const { orgId, id } = await apiKeyCredential("mpc-reject-rotated");
    for (let i = 0; i < 4; i++) await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    await updateModelProviderCredential(orgAdmin(orgId), id, { apiKey: "sk-rotated" });
    for (let i = 0; i < 6; i++) await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    expect(await flagged(orgId, id)).toBe(false);
  });

  it("never flags the rotated key when the threshold rejection interleaves with the rotation", async () => {
    const { orgId, id } = await apiKeyCredential("mpc-reject-race");
    for (let round = 0; round < 10; round++) {
      const key = `sk-round-${round}`;
      await updateModelProviderCredential(orgAdmin(orgId), id, { apiKey: key });
      for (let i = 0; i < 4; i++) await recordModelCredentialRejection(orgId, id, key);
      const next = `sk-round-${round}-next`;
      await Promise.all([
        recordModelCredentialRejection(orgId, id, key),
        updateModelProviderCredential(orgAdmin(orgId), id, { apiKey: next }),
      ]);
      expect((await loadInferenceCredentials(orgId, id))?.apiKey).toBe(next);
      expect(await flagged(orgId, id)).toBe(false);
    }
  });

  it("flags a key rejected on every call, however far apart, at the threshold", async () => {
    const { orgId, id } = await apiKeyCredential("mpc-reject-dead");
    const max = getEnv().INTEGRATION_REFRESH_MAX_FAILURES;
    for (let i = 1; i < max; i++) await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    expect(await flagged(orgId, id)).toBe(false);
    await recordModelCredentialRejection(orgId, id, PLAINTEXT);
    expect(await flagged(orgId, id)).toBe(true);
  });

  it("a successful call ends the streak, so interleaved rejections never flag the key", async () => {
    const { orgId, id } = await apiKeyCredential("mpc-reject-healthy");
    const max = getEnv().INTEGRATION_REFRESH_MAX_FAILURES;
    for (let i = 0; i < 2 * max; i++) {
      await recordModelCredentialRejection(orgId, id, PLAINTEXT);
      await clearModelCredentialRejections(orgId, id);
    }
    expect(await flagged(orgId, id)).toBe(false);
    const [row] = await db
      .select({ count: modelProviderCredentials.refreshFailureCount })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, id));
    expect(row!.count).toBe(0);
  });

  it("never flags an OAuth credential", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-reject-oauth" });
    const id = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "Subscription",
      providerId: "test-oauth",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Date.now() + 3_600_000,
    });

    for (let i = 0; i < 6; i++) await recordModelCredentialRejection(ctx.orgId, id, "access-1");
    expect(await flagged(ctx.orgId, id)).toBe(false);
  });
});

/**
 * Aggregator + inference loader — the two pieces of glue that fan
 * (system env-driven keys + DB rows) into a single UI list and a single
 * inference-credential lookup. Both legs must:
 *   - never leak the plaintext apiKey in the list shape
 *   - decrypt successfully for the owning org, return null for any other
 *   - propagate OAuth-only signals (providerId, accountId) through
 *     `loadInferenceCredentials` so the inference path can branch on them
 *   - treat a credential flagged `needsReconnection` as missing
 *
 * The OAuth setup uses `importOAuthModelProviderConnection` rather than
 * hand-building rows so it mirrors the prod control-flow exactly. Past
 * regressions in this path (read returned null for OAuth rows; accountId
 * silently dropped from the return shape) reached production because
 * nothing in the test suite exercised this leg end-to-end.
 */
describe("model-provider-credentials service — aggregator + inference loader", () => {
  const TEST_OAUTH = "test-oauth";

  beforeEach(async () => {
    await truncateAll();
  });

  describe("listOrgModelProviderCredentials (system + DB merge)", () => {
    it("returns custom DB rows tagged source='custom' and never leaks plaintext", async () => {
      const ctx = await createTestContext({ orgSlug: "agg-list-custom" });
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "Anthropic",
        providerId: "anthropic",
        apiKey: PLAINTEXT,
      });

      const list = await listOrgModelProviderCredentials(adminCaller(ctx.orgId));
      const custom = list.filter((k) => k.source === "custom");
      expect(custom).toHaveLength(1);
      // The aggregated UI shape never carries plaintext or the encrypted blob.
      const serialized = JSON.stringify(custom[0]);
      expect(serialized).not.toContain(PLAINTEXT);
      expect(serialized).not.toContain("credentialsEncrypted");
      expect(serialized).not.toContain("apiKey");
      expect(custom[0]!.apiShape).toBe("anthropic-messages");
      expect(custom[0]!.authMode).toBe("api_key");
    });

    it("surfaces OAuth credentials with providerId + authMode='oauth'", async () => {
      const user = await createTestUser();
      const { org } = await createTestOrg(user.id, { slug: "agg-list-oauth" });
      const imported = await importOAuthModelProviderConnection({
        orgId: org.id,
        userId: user.id,
        ownerUserId: user.id,
        providerId: TEST_OAUTH,
        label: "Test OAuth",
        accessToken: "access-list-1",
        refreshToken: "refresh-list-1",
        expiresAt: Date.now() + 3600 * 1000,
        email: "user@example.com",
      });

      // The owner sees their personal subscription's email; another admin would not.
      const list = await listOrgModelProviderCredentials({
        ...adminCaller(org.id),
        userId: user.id,
      });
      const oauth = list.find((k) => k.id === imported.credentialId);
      expect(oauth).toBeDefined();
      expect(oauth!.source).toBe("custom");
      expect(oauth!.authMode).toBe("oauth2");
      expect(oauth!.providerId).toBe(TEST_OAUTH);
      expect(oauth!.id).toBe(imported.credentialId);
      expect(oauth!.oauth_email).toBe("user@example.com");
      expect(oauth!.needs_reconnection).toBe(false);
    });

    it("flags a credential whose blob no longer decrypts, in either auth mode", async () => {
      // The models tab badges such a credential's models "unavailable" and
      // sends the user here to reconnect or replace it. Before this, the flag
      // was OAuth-only and read off the decrypted blob — so an undecryptable
      // blob (`blob === null`, hence `isOauth === false`) rendered as a
      // perfectly healthy credential with no Reconnect button.
      const ctx = await createTestContext({ orgSlug: "agg-list-corrupt" });
      const { id: apiKeyId } = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "OpenAI",
        providerId: "openai",
        apiKey: PLAINTEXT,
      });
      const oauthId = await createOAuthCredential({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "Subscription",
        providerId: TEST_OAUTH,
        accessToken: "a",
        refreshToken: "r",
        expiresAt: null,
      });
      await corruptCredentialBlob(apiKeyId);
      await corruptCredentialBlob(oauthId);

      const list = await listOrgModelProviderCredentials(adminCaller(ctx.orgId));
      expect(list.find((k) => k.id === apiKeyId)!.needs_reconnection).toBe(true);
      const oauth = list.find((k) => k.id === oauthId)!;
      expect(oauth.needs_reconnection).toBe(true);
      // `authMode` comes from the registry, not the blob, so the Reconnect
      // button (gated on authMode === "oauth2" && needs_reconnection) shows.
      expect(oauth.authMode).toBe("oauth2");
      // Same verdict as the inference path, which is what the model list flags on.
      expect(await loadInferenceCredentials(ctx.orgId, apiKeyId)).toBeNull();
      expect(await loadInferenceCredentials(ctx.orgId, oauthId)).toBeNull();
    });

    it("shows a credential under a missing kid as it is, 503s inference, and rotates its key", async () => {
      // A missing key is the operator's to restore: no "reconnect" badge, but no secret either.
      const ctx = await createTestContext({ orgSlug: "agg-list-missing-kid" });
      const { id: apiKeyId } = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId: null,
        label: "OpenAI",
        providerId: "openai",
        apiKey: PLAINTEXT,
      });
      await db
        .update(modelProviderCredentials)
        .set({ credentialsEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
        .where(eq(modelProviderCredentials.id, apiKeyId));

      const listed = (await listOrgModelProviderCredentials(adminCaller(ctx.orgId))).find(
        (k) => k.id === apiKeyId,
      );
      expect(listed!.needs_reconnection).toBe(false);
      await expect(loadInferenceCredentials(ctx.orgId, apiKeyId)).rejects.toMatchObject({
        status: 503,
        code: "encryption_key_unavailable",
      });
      // The repair gesture never reads the old blob.
      await updateModelProviderCredential(orgAdmin(ctx.orgId), apiKeyId, { apiKey: "sk-rotated" });
      expect((await loadInferenceCredentials(ctx.orgId, apiKeyId))!.apiKey).toBe("sk-rotated");
    });
  });

  describe("loadInferenceCredentials — DB path (api_key + OAuth)", () => {
    it("returns plaintext only for the owning org (cross-org isolation)", async () => {
      const ctxA = await createTestContext({ orgSlug: "agg-load-iso-a" });
      const ctxB = await createTestContext({ orgSlug: "agg-load-iso-b" });
      const { id: idA } = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: ctxA.orgId,
        userId: ctxA.user.id,
        ownerUserId: null,
        label: "A",
        providerId: "anthropic",
        apiKey: "secret-a",
      });

      const leaked = await loadInferenceCredentials(ctxB.orgId, idA);
      expect(leaked).toBeNull();

      const own = await loadInferenceCredentials(ctxA.orgId, idA);
      expect(own?.apiKey).toBe("secret-a");
      expect(own?.apiShape).toBe("anthropic-messages");
      expect(own?.baseUrl).toBe("https://api.anthropic.com");
    });

    it("returns access token + providerId for OAuth rows (regression: no null on read)", async () => {
      const user = await createTestUser();
      const { org } = await createTestOrg(user.id, { slug: "agg-load-oauth" });
      const imported = await importOAuthModelProviderConnection({
        orgId: org.id,
        userId: user.id,
        ownerUserId: user.id,
        providerId: TEST_OAUTH,
        label: "Test OAuth",
        accessToken: "access-load",
        refreshToken: "refresh-load",
        expiresAt: Date.now() + 3600 * 1000,
      });

      const creds = await loadInferenceCredentials(org.id, imported.credentialId);
      expect(creds).not.toBeNull();
      // Regression guard: OAuth rows must not return null on read.
      expect(creds!.apiKey).toBe("access-load");
      // providerId is what the inference probe branches on to apply
      // provider-specific request shaping.
      expect(creds!.providerId).toBe(TEST_OAUTH);
      // Provider-specific identity-claim plumbing (e.g. JWT claim →
      // sidecar header) is covered by each module's own integration tests.
    });

    it("returns null when the underlying OAuth credential is flagged needsReconnection", async () => {
      const user = await createTestUser();
      const { org } = await createTestOrg(user.id, { slug: "agg-load-revoked" });
      const imported = await importOAuthModelProviderConnection({
        orgId: org.id,
        userId: user.id,
        ownerUserId: user.id,
        providerId: TEST_OAUTH,
        label: "Test OAuth (about to revoke)",
        accessToken: "access-revoke",
        refreshToken: "refresh-revoke",
        expiresAt: Date.now() + 3600 * 1000,
      });

      // Simulate the refresh path flagging the credential after a
      // 400 invalid_grant from the upstream provider.
      await markCredentialNeedsReconnection(org.id, imported.credentialId, "refresh_token_revoked");

      // The loader returns null when the row's `needs_reconnection` column
      // is set, so callers fall through to their own "credential unusable"
      // handling (route returns 404).
      const creds = await loadInferenceCredentials(org.id, imported.credentialId);
      expect(creds).toBeNull();
    });

    it("returns null for an unknown id", async () => {
      const ctx = await createTestContext({ orgSlug: "agg-load-missing" });
      const creds = await loadInferenceCredentials(
        ctx.orgId,
        "00000000-0000-0000-0000-000000000000",
      );
      expect(creds).toBeNull();
    });
  });
});

/**
 * Model-alias leak hardening (#727, Threat A): a BUILT-IN credential
 * (`SYSTEM_PROVIDER_KEYS`) whose every backing model is an alias must hide its
 * binding (`apiShape`/`baseUrl`) in the aggregated list — exposing the endpoint
 * host would reveal the hidden provider to an org admin who can read
 * credentials but never configured the env key. A built-in key backing any
 * non-aliased model keeps its binding (that model exposes it anyway). Custom
 * credentials are out of scope — the admin configured the binding themselves.
 */
describe("listOrgModelProviderCredentials — built-in alias-only binding mask", () => {
  beforeEach(async () => {
    await truncateAll();
    seedTestModelProviders();
  });

  // Restore an empty system-keys state so later files in the same process
  // aren't poisoned (this suite mutates the module-static registry).
  afterEach(() => {
    initSystemModelProviderKeys([]);
  });

  it("nulls apiShape/baseUrl for a built-in key whose models are ALL aliases", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-alias-only" });
    initSystemModelProviderKeys([
      {
        id: "sys-alias-only",
        providerId: "anthropic",
        apiKey: "sk-ant-secret",
        models: [
          { id: "appstrate-medium", modelId: "claude-sonnet-4-6", label: "Medium", aliased: true },
          { id: "appstrate-large", modelId: "claude-opus-4-8", label: "Large", aliased: true },
        ],
      },
    ]);

    const list = await listOrgModelProviderCredentials(adminCaller(ctx.orgId));
    const entry = list.find((c) => c.id === "sys-alias-only");
    expect(entry).toBeDefined();
    expect(entry!.source).toBe("built-in");
    expect(entry!.apiShape).toBeNull();
    expect(entry!.base_url).toBeNull();
    // The label is masked too, and asserting it POSITIVELY is what makes this
    // case discriminate: dropping the mask yields the provider display name
    // ("Anthropic"), which contains none of the lowercase substrings below.
    expect(entry!.label).toBe("System models");
    // The backing host/model id must not appear anywhere in the serialized
    // view — including the vendor name in its display casing.
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("Anthropic");
    expect(serialized).not.toContain("anthropic.com");
    expect(serialized).not.toContain("anthropic-messages");
    expect(serialized).not.toContain("claude-");
  });

  it("keeps apiShape/baseUrl for a built-in key backing any non-aliased model", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-mixed" });
    initSystemModelProviderKeys([
      {
        id: "sys-mixed",
        providerId: "anthropic",
        apiKey: "sk-ant-secret",
        models: [
          { id: "appstrate-medium", modelId: "claude-sonnet-4-6", label: "Medium", aliased: true },
          // A plain, non-aliased model under the same key — its binding is
          // visible via /api/models anyway, so the credential stays unmasked.
          { id: "plain-haiku", modelId: "claude-haiku-4-5", aliased: false },
        ],
      },
    ]);

    const list = await listOrgModelProviderCredentials(adminCaller(ctx.orgId));
    const entry = list.find((c) => c.id === "sys-mixed");
    expect(entry).toBeDefined();
    expect(entry!.apiShape).toBe("anthropic-messages");
    expect(entry!.base_url).toBe("https://api.anthropic.com");
  });
});

describe("model-provider-credentials service — visibility and the personal-credential policy", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("mayProbeCredential: an org credential needs readsOrg, a personal one its owner alone", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-visible" });
    const member = await memberContext(ctx, "member");
    const reader = await memberContext(ctx, "member");
    const { id: orgCredentialId } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "test-apikey",
      apiKey: "sk-org",
      configId: await seedModelConfigFor(ctx.orgId, "test-apikey"),
    });
    await seedModelConfigFor(ctx.orgId, "test-oauth", null, "members");
    const personalId = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: member.user.id,
      ownerUserId: member.user.id,
      label: "Member subscription",
      providerId: "test-oauth",
      accessToken: "at-member",
      refreshToken: "rt-member",
    });
    const memberCaller: ModelCredentialCaller = {
      orgId: ctx.orgId,
      userId: member.user.id,
      readsOrg: false,
      writesOrg: false,
      deletesOrg: false,
      connects: true,
      createsConfigs: true,
    };
    const readerCaller: ModelCredentialCaller = {
      ...memberCaller,
      userId: reader.user.id,
      readsOrg: true,
    };

    expect(await mayProbeCredential(memberCaller, orgCredentialId)).toBe(false);
    expect(await mayProbeCredential(readerCaller, orgCredentialId)).toBe(true);
    expect(await mayProbeCredential(memberCaller, personalId)).toBe(true);
    expect(await mayProbeCredential(readerCaller, personalId)).toBe(false);
    expect(await mayProbeCredential(memberCaller, crypto.randomUUID())).toBe(false);

    const otherOrg = await createTestContext({ orgSlug: "mpc-svc-visible-b" });
    expect(await mayProbeCredential({ ...readerCaller, orgId: otherOrg.orgId }, personalId)).toBe(
      false,
    );
  });

  it("mayProbeCredential refuses the owner's personal credential with 409 once its configuration is provided by the organization", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-probe-policy" });
    const personalId = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "My subscription",
      providerId: "test-oauth",
      accessToken: "at",
      refreshToken: "rt",
    });
    const { id: orgCredentialId } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "test-apikey",
      apiKey: "sk-org",
      configId: await seedModelConfigFor(ctx.orgId, "test-apikey"),
    });
    const caller: ModelCredentialCaller = {
      orgId: ctx.orgId,
      userId: ctx.user.id,
      readsOrg: true,
      writesOrg: true,
      deletesOrg: true,
      connects: true,
      createsConfigs: true,
    };
    await forceModelConfigSide(ctx.orgId, "test-oauth", "organization");

    const error = await mayProbeCredential(caller, personalId).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).code).toBe("model_config_provided_by_organization");
    // The org credential stays probeable.
    expect(await mayProbeCredential(caller, orgCredentialId)).toBe(true);
  });

  it("assertCredentialEditable: deleting takes delete, editing takes write, on org and member rows", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-editable" });
    const member = await memberContext(ctx, "member");
    const { id: orgCredentialId } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "test-apikey",
      apiKey: "sk-org",
      configId: await seedModelConfigFor(ctx.orgId, "test-apikey"),
    });
    await seedModelConfigFor(ctx.orgId, "test-oauth", null, "members");
    const personalId = await createOAuthCredential({
      orgId: ctx.orgId,
      userId: member.user.id,
      ownerUserId: member.user.id,
      label: "Member subscription",
      providerId: "test-oauth",
      accessToken: "at-member",
      refreshToken: "rt-member",
    });
    const base: ModelCredentialCaller = {
      orgId: ctx.orgId,
      userId: ctx.user.id,
      readsOrg: true,
      writesOrg: false,
      deletesOrg: false,
      connects: false,
      createsConfigs: false,
    };
    const writer = { ...base, writesOrg: true };
    const deleter = { ...base, deletesOrg: true };
    const refused = (caller: ModelCredentialCaller, id: string, action: "edit" | "delete") =>
      assertCredentialEditable(caller, id, action).then(
        () => false,
        (err: unknown) => err instanceof ApiError && err.status === 404,
      );

    expect(await refused(writer, orgCredentialId, "edit")).toBe(false);
    expect(await refused(writer, orgCredentialId, "delete")).toBe(true);
    expect(await refused(deleter, orgCredentialId, "delete")).toBe(false);
    expect(await refused(deleter, orgCredentialId, "edit")).toBe(true);
    // Break-glass on a member's own credential: delete only, and only with `delete`.
    expect(await refused(writer, personalId, "delete")).toBe(true);
    expect(await refused(deleter, personalId, "delete")).toBe(false);
    expect(await refused(deleter, personalId, "edit")).toBe(true);
  });

  it("a side change and a connection admission settle in one order: never a connection of the abandoned side", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-side-race" });
    const configId = await seedModelConfigFor(ctx.orgId, "test-apikey");
    const sideOf = async () =>
      (await db.select().from(modelConfigs).where(eq(modelConfigs.id, configId)))[0]!.providedBy;
    for (let round = 0; round < 3; round++) {
      await db.delete(modelProviderCredentials);
      await forceModelConfigSide(ctx.orgId, "test-apikey", "organization");
      const [created, switched] = await Promise.allSettled([
        createApiKeyCredential({
          mayCreateConfig: false,
          orgId: ctx.orgId,
          userId: ctx.user.id,
          ownerUserId: null,
          label: `Org key ${round}`,
          providerId: "test-apikey",
          apiKey: "sk-org",
          configId,
        }),
        updateModelConfig(ctx.orgId, configId, { providedBy: "members" }),
      ]);
      const connections = await db
        .select({ id: modelProviderCredentials.id })
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.configId, configId));
      if ((await sideOf()) === "members") {
        expect(connections).toHaveLength(0);
        expect(created.status === "rejected" && (created.reason as ApiError).code).toBe(
          "model_config_provided_by_members",
        );
      } else {
        expect(connections).toHaveLength(1);
        expect(switched.status === "rejected" && (switched.reason as ApiError).code).toBe(
          "model_config_has_connections",
        );
      }
    }
  });

  it("createOAuthCredential refuses a connection of the side its configuration is not provided by", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-policy" });
    await seedModelConfigFor(ctx.orgId, "test-oauth");
    const create = (ownerUserId: string | null) =>
      createOAuthCredential({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        ownerUserId,
        label: "Subscription",
        providerId: "test-oauth",
        accessToken: "at",
        refreshToken: "rt",
      });

    const error = await create(ctx.user.id).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("model_config_provided_by_organization");
    expect((error as ApiError).status).toBe(409);
    expect(await db.select().from(modelProviderCredentials)).toHaveLength(0);

    // An organization subscription is of the configuration's side.
    const orgSubscriptionId = await create(null);
    await db.delete(modelProviderCredentials);
    await forceModelConfigSide(ctx.orgId, "test-oauth", "members");
    expect(((await create(null).catch((err: unknown) => err)) as ApiError).code).toBe(
      "model_config_provided_by_members",
    );
    expect(await create(ctx.user.id)).toEqual(expect.any(String));
    expect(orgSubscriptionId).toEqual(expect.any(String));
  });

  it("creates a missing family configuration on the side of the connection that creates it", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-implicit-side" });
    await createOAuthCredential({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: ctx.user.id,
      label: "Mine",
      providerId: "test-oauth",
      accessToken: "at",
      refreshToken: "rt",
    });
    await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "anthropic",
      apiKey: "sk-org",
    });
    const sides = await db
      .select({ providerId: modelConfigs.providerId, providedBy: modelConfigs.providedBy })
      .from(modelConfigs)
      .where(eq(modelConfigs.orgId, ctx.orgId));
    expect(new Map(sides.map((r) => [r.providerId, r.providedBy]))).toEqual(
      new Map([
        [configProviderOf("test-oauth"), "members"],
        [configProviderOf("anthropic"), "organization"],
      ]),
    );
  });
});

describe("model-provider-credentials service — membership lock on creation", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("refuses a personal API-key credential owned by a non-member, and admits a member's", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-lock-key" });
    const member = await memberContext(ctx, "member");
    const outsider = await createTestUser();
    // A personal credential may not pick its endpoint: the provider must not be overridable.
    resetModelProviders();
    registerModelProvider({
      providerId: "personal-fixed-key",
      displayName: "Fixed key",
      iconUrl: "openai",
      description: "",
      docsUrl: "",
      apiShape: "openai-completions",
      defaultBaseUrl: "https://fixed.example.test/v1",
      baseUrlOverridable: false,
      authMode: "api_key",
      featuredModels: [],
    });
    try {
      const createFor = (userId: string) =>
        createApiKeyCredential({
          mayCreateConfig: true,
          orgId: ctx.orgId,
          userId,
          ownerUserId: userId,
          label: "Mine",
          providerId: "personal-fixed-key",
          apiKey: "sk-personal",
        });

      const error = await createFor(outsider.id).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(403);
      expect(
        await db
          .select()
          .from(modelProviderCredentials)
          .where(eq(modelProviderCredentials.ownerUserId, outsider.id)),
      ).toHaveLength(0);

      // Control: the same call for a member of the org succeeds.
      expect((await createFor(member.user.id)).id).toEqual(expect.any(String));
    } finally {
      seedTestModelProviders();
    }
  });

  it("refuses a subscription owned by a non-member, and admits a member's", async () => {
    const ctx = await createTestContext({ orgSlug: "mpc-svc-lock-oauth" });
    const member = await memberContext(ctx, "member");
    const outsider = await createTestUser();
    await seedModelConfigFor(ctx.orgId, "test-oauth", null, "members");
    const createFor = (userId: string) =>
      createOAuthCredential({
        orgId: ctx.orgId,
        userId,
        ownerUserId: userId,
        label: "Subscription",
        providerId: "test-oauth",
        accessToken: "at",
        refreshToken: "rt",
      });

    const error = await createFor(outsider.id).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect(
      await db
        .select()
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.ownerUserId, outsider.id)),
    ).toHaveLength(0);

    // Control: the same call for a member of the org succeeds.
    expect(await createFor(member.user.id)).toEqual(expect.any(String));
  });
});

/**
 * Truth table of the action rules. Callers are the grant sets the org roles
 * produce (admin: all four; member: `connect` alone), plus a reader and a
 * delegate (an API key: org grants, no payer, so it owns nothing).
 */
describe("model-provider-credentials service — credentialActions and reconnectVerdict", () => {
  const none = {
    orgId: "org",
    userId: "caller",
    readsOrg: false,
    writesOrg: false,
    deletesOrg: false,
    connects: false,
    createsConfigs: false,
  } satisfies ModelCredentialCaller;
  const callers = {
    admin: {
      ...none,
      readsOrg: true,
      writesOrg: true,
      deletesOrg: true,
      connects: true,
      createsConfigs: true,
    },
    member: { ...none, connects: true, createsConfigs: true },
    reader: { ...none, readsOrg: true },
    delegate: { ...none, userId: null, readsOrg: true, writesOrg: true, deletesOrg: true },
  } satisfies Record<string, ModelCredentialCaller>;
  const owners = { org: null, own: "caller", other: "someone-else" } as const;
  const providers = { api_key: "openai", oauth2: "test-oauth" } as const;

  type Row = [
    caller: keyof typeof callers,
    owner: keyof typeof owners,
    authMode: keyof typeof providers,
    providedBy: ModelConfigProvidedBy,
    expected: ModelProviderCredentialAction[],
  ];
  const rows: Row[] = [
    // An organization credential: `test` and `reconnect` while its configuration is the organization's.
    ["admin", "org", "api_key", "organization", ["edit", "delete", "test"]],
    ["admin", "org", "oauth2", "organization", ["edit", "delete", "test", "reconnect"]],
    ["admin", "org", "oauth2", "members", ["edit", "delete"]],
    ["delegate", "org", "oauth2", "organization", ["edit", "delete", "test", "reconnect"]],
    ["reader", "org", "oauth2", "organization", ["test"]],
    ["member", "org", "api_key", "organization", []],
    ["member", "org", "oauth2", "organization", []],
    // The caller's own personal credential: `test` and `reconnect` while its configuration is the members'.
    ["member", "own", "api_key", "members", ["edit", "delete", "test"]],
    ["member", "own", "api_key", "organization", ["edit", "delete"]],
    ["member", "own", "oauth2", "members", ["edit", "delete", "test", "reconnect"]],
    ["member", "own", "oauth2", "organization", ["edit", "delete"]],
    ["admin", "own", "oauth2", "members", ["edit", "delete", "test", "reconnect"]],
    ["admin", "own", "oauth2", "organization", ["edit", "delete"]],
    ["reader", "own", "oauth2", "members", ["test"]],
    // Another member's personal credential: break-glass delete, nothing else.
    ["admin", "other", "api_key", "members", ["delete"]],
    ["admin", "other", "oauth2", "members", ["delete"]],
    ["delegate", "other", "oauth2", "members", ["delete"]],
    ["member", "other", "oauth2", "members", []],
    ["reader", "other", "oauth2", "members", []],
  ];

  for (const [caller, owner, authMode, providedBy, expected] of rows) {
    it(`${caller} on ${owner}'s ${authMode} credential, provided by ${providedBy}: [${expected.join(", ")}]`, () => {
      const credential = {
        source: "custom",
        ownerUserId: owners[owner],
        authMode,
        providerId: providers[authMode],
      } as const;
      expect(credentialActions(callers[caller], credential, providedBy)).toEqual(expected);
    });
  }

  it("reconnectVerdict: an OAuth credential of the pairing's provider the caller may edit, whatever its side", () => {
    const subscription = {
      source: "custom",
      ownerUserId: null,
      authMode: "oauth2",
      providerId: "test-oauth",
    } as const;
    const own = { ...subscription, ownerUserId: "caller" } as const;
    const others = { ...subscription, ownerUserId: "someone-else" } as const;

    expect(reconnectVerdict(callers.admin, subscription, "test-oauth")).toBe(true);
    expect(reconnectVerdict(callers.admin, subscription, "test-oauth-hooks")).toBe(false);
    expect(
      reconnectVerdict(callers.admin, { ...subscription, source: "built-in" }, "test-oauth"),
    ).toBe(false);
    expect(reconnectVerdict(callers.member, own, "test-oauth")).toBe(true);
    expect(reconnectVerdict(callers.admin, others, "test-oauth")).toBe(false);
    expect(reconnectVerdict(callers.member, subscription, "test-oauth")).toBe(false);
  });

  it("a reader gets only test on a built-in credential, a member nothing", () => {
    const builtIn = { source: "built-in", ownerUserId: null, authMode: "api_key" } as const;
    expect(credentialActions(callers.reader, builtIn, "organization")).toEqual(["test"]);
    expect(credentialActions(callers.member, builtIn, "organization")).toEqual([]);
  });
});
