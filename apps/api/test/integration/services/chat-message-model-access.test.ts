// SPDX-License-Identifier: Apache-2.0

/** What serves a message on a model, and the usage row of the conversation's title. */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions, llmUsage, modelProviderCredentials } from "@appstrate/db/schema";
import type { SubscriptionModelRequests } from "@appstrate/runner-pi";
import type { ChatUsageRecord } from "@appstrate/runner-pi/model-binding";
import { encryptCredentials } from "@appstrate/connect";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  createTestContext,
  createTestUser,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedModelConfigFor,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedRun,
} from "../../helpers/seed.ts";
import { TEST_OAUTH_MODEL_ID, TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { listOrgModels, loadModel, requireBoundModel } from "../../../src/services/org-models.ts";
import { createOrgModel } from "../../helpers/run-connection-fixtures.ts";
import { bindLoopModel } from "../../../src/services/run-loop/loop-model.ts";
import { bindMessageModel, pickModel } from "../../../src/services/chat-messages/model.ts";
import {
  recordChatUsage,
  resolveServedModel,
} from "../../../src/services/chat-messages/model-access.ts";
import {
  LLM_FIRST_RESPONSE_TIMEOUT_MS,
  LLM_STREAM_IDLE_TIMEOUT_MS,
} from "../../../src/services/llm-proxy/helpers.ts";
import { initProxyLimits } from "../../../src/services/proxy-limits.ts";
import { logger } from "../../../src/lib/logger.ts";

// The system model registry and the llm-proxy's limits, which the HTTP harness initializes.
initSystemModelProviderKeys();
initProxyLimits();

interface ServedSubscription {
  credentialId: string;
  accessToken: string;
  requests: SubscriptionModelRequests;
}

describe("resolveServedModel", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    // Restores the registry baseline, which registers `test-oauth`: this file
    // does not import the app helper that seeds it at boot.
    seedTestModelProviders();
    ctx = await createTestContext();
  });

  /**
   * What serves `userId` on a model that some credential serves; a subscription, as the message's
   * run calls it.
   */
  async function serve(
    presetId: string,
    userId = ctx.user.id,
  ): Promise<{ connectionLabel?: string; subscription?: ServedSubscription } | null> {
    const model = requireBoundModel((await loadModel(ctx.orgId, presetId, userId))!, userId);
    const served = await resolveServedModel(ctx.orgId, model);
    if (!served || !model.credentialId) return served;
    const { id } = await seedRun({
      packageId: null,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId,
      modelCredentialId: model.credentialId,
      modelSource: model.credentialSource,
      payerUserId: model.payerUserId ?? null,
    });
    const run = { id, orgId: ctx.orgId };
    const binding = bindLoopModel({ run, model });
    if (binding.authMode === "proxy") return served;
    const { requests } = binding;
    const accessToken = await requests.auth.current();
    return { ...served, subscription: { credentialId: model.credentialId, accessToken, requests } };
  }

  /** {@link serve}, by a subscription. */
  async function subscriptionOf(presetId: string, userId?: string) {
    const served = await serve(presetId, userId);
    if (!served?.subscription) throw new Error("expected a subscription");
    return served.subscription;
  }

  /** The test user's own subscription: a personal credential. */
  async function seedOauthCredential(): Promise<string> {
    const row = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Test OAuth",
      accessToken: "test-access",
      refreshToken: "test-refresh",
      // Fresh token — a null/past expiry makes the resolver hit the (absent)
      // refresh endpoint over the network.
      expiresAt: Date.now() + 3_600_000,
      createdBy: ctx.user.id,
      ownerUserId: ctx.user.id,
    });
    return row.id;
  }

  /** A subscription model with no organization connection: each member's own serves it. */
  async function createSubscriptionModel(label: string): Promise<string> {
    return createOrgModel(
      ctx.orgId,
      label,
      TEST_OAUTH_MODEL_ID,
      ctx.user.id,
      await seedModelConfigFor(ctx.orgId, TEST_OAUTH_PROVIDER_ID),
    );
  }

  /** Whether the credential's row is flagged as needing a reconnect. */
  async function storedNeedsReconnection(credentialId: string): Promise<boolean> {
    const [row] = await db
      .select({ flagged: modelProviderCredentials.needsReconnection })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, credentialId))
      .limit(1);
    return row!.flagged;
  }

  it("never serves an alias of a subscription, even the author's own", async () => {
    // The member's own subscription is present: it must not serve an aliased row either.
    await seedOauthCredential();
    // An alias is always bound (`org_models_alias_bound`): here to an organization subscription.
    const orgSubscription = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Org OAuth",
      accessToken: "org-access",
      refreshToken: "org-refresh",
      expiresAt: Date.now() + 3_600_000,
      createdBy: ctx.user.id,
    });
    // An alias of a subscription configuration, written directly.
    const row = await seedOrgModel({
      orgId: ctx.orgId,
      configId: orgSubscription.configId!,
      label: "Masked Subscription",
      modelId: TEST_OAUTH_MODEL_ID,
      aliased: true,
      enabled: true,
    });

    await expect(serve(row.id)).rejects.toMatchObject({ code: "model_credential_required" });
  });

  it("resolves an unbound subscription model through the payer's own subscription, on the Pi chat engine binding", async () => {
    const credentialId = await seedOauthCredential();
    const presetId = await createSubscriptionModel("Subscribed");

    expect(await serve(presetId)).toMatchObject({
      connectionLabel: "Test OAuth",
      subscription: { credentialId, accessToken: "test-access" },
    });
    // The binding reads the row's Pi key from the listing, not its Appstrate id.
    const row = (await listOrgModels(ctx.orgId, null)).find((m) => m.id === presetId);
    expect(row?.pi_provider).toBe("openai");
  });

  describe("a subscription whose access token expired", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    /** The member's own expired subscription, and an unbound model it serves. */
    async function expiredSubscription(
      tokenEndpoint: () => Response,
    ): Promise<{ presetId: string; credentialId: string }> {
      const row = await seedOrgModelProviderOAuth({
        orgId: ctx.orgId,
        providerId: TEST_OAUTH_PROVIDER_ID,
        label: "Test OAuth",
        accessToken: "stale",
        refreshToken: "test-refresh",
        expiresAt: Date.now() - 10_000,
        createdBy: ctx.user.id,
        ownerUserId: ctx.user.id,
      });
      globalThis.fetch = (async () => tokenEndpoint()) as unknown as typeof fetch;
      const presetId = await createSubscriptionModel("Subscribed");
      return { presetId, credentialId: row.id };
    }

    it("resolves to a reconnect when the provider refuses the refresh token", async () => {
      const { presetId, credentialId } = await expiredSubscription(() =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      );

      expect(await serve(presetId)).toBeNull();
      // The flag is stored on the member's personal credential.
      expect(await storedNeedsReconnection(credentialId)).toBe(true);
    });

    it("hands the turn requests that read, renew and declare dead the stored credential", async () => {
      let refusesRefresh = false;
      const { presetId, credentialId } = await expiredSubscription(() =>
        refusesRefresh
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({ access_token: "renewed", refresh_token: "r2", expires_in: 3_600 }),
      );
      const { auth, bounds } = (await subscriptionOf(presetId)).requests;
      expect(await auth.current()).toBe("renewed");
      expect(bounds).toEqual({
        firstResponseMs: LLM_FIRST_RESPONSE_TIMEOUT_MS,
        idleMs: LLM_STREAM_IDLE_TIMEOUT_MS,
      });

      refusesRefresh = true;
      const refusal = await auth.renewed().catch((err: unknown) => err);
      expect(auth.isDead(refusal)).toBe(true);
      expect(await storedNeedsReconnection(credentialId)).toBe(true);
      expect(String(refusal)).not.toContain("r2");
    });

    it("throws, and asks for no reconnect, when the token endpoint is down", async () => {
      const { presetId, credentialId } = await expiredSubscription(
        () => new Response("down", { status: 503 }),
      );

      await expect(serve(presetId)).rejects.toThrow();
      expect(await storedNeedsReconnection(credentialId)).toBe(false);
    });
  });

  it("hands the next turn to the payer's API key once the subscription's quota is exhausted", async () => {
    await seedOauthCredential();
    await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "openai",
      label: "My key",
      ownerUserId: ctx.user.id,
      createdBy: ctx.user.id,
    });
    const presetId = await createSubscriptionModel("Subscribed");
    const { requests } = await subscriptionOf(presetId);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        { error: { type: "usage_limit_reached" } },
        { status: 429 },
      )) as unknown as typeof fetch;
    try {
      const refused = await requests.fetch("https://provider.test/responses", {
        headers: { authorization: `Bearer ${await requests.auth.current()}` },
      });
      expect(refused.status).toBe(429);
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(await serve(presetId)).toEqual({ connectionLabel: "My key" });
  });

  it("hands a message no token but of the subscription its run is pinned to", async () => {
    await seedOauthCredential();
    const presetId = await createSubscriptionModel("Subscribed");
    const listed = pickModel(await listOrgModels(ctx.orgId, ctx.user.id), presetId);
    /** The token doors of a message and of its title, its run recording what serves it, or `pin`. */
    const doorsOf = async (runId: string, pin: { modelCredentialId?: string } = {}) => {
      const bound = await bindMessageModel(
        { model: listed, generation: {}, choose: {} },
        { orgId: ctx.orgId, userId: ctx.user.id, chatSessionId: "chs_1", runId },
      );
      if (!("model" in bound)) throw new Error("expected a model");
      const { binding, titleBinding, columns } = bound.model;
      await seedRun({
        ...columns,
        ...pin,
        id: runId,
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      return [binding, titleBinding].map((each) => {
        if (each.authMode !== "oauth2") throw new Error("expected a subscription");
        return each.requests.auth;
      });
    };
    for (const auth of await doorsOf("run_own")) expect(await auth.current()).toBe("test-access");

    const other = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      accessToken: "other-access",
      expiresAt: Date.now() + 3_600_000,
    });
    const tokenEndpoint = spyOn(globalThis, "fetch").mockRejectedValue(new Error("never asked"));
    try {
      for (const auth of await doorsOf("run_other", { modelCredentialId: other.id })) {
        await expect(auth.current()).rejects.toMatchObject({ status: 403 });
        await expect(auth.renewed()).rejects.toMatchObject({ status: 403 });
      }
      expect(tokenEndpoint).not.toHaveBeenCalled();
    } finally {
      tokenEndpoint.mockRestore();
    }
  });

  it("serves a member-held model from that member's own subscription, never another's", async () => {
    const other = await createTestUser({ email: `member-${crypto.randomUUID()}@example.test` });
    const configId = await seedModelConfigFor(ctx.orgId, TEST_OAUTH_PROVIDER_ID, null, "members");
    await db.insert(modelProviderCredentials).values({
      orgId: ctx.orgId,
      configId,
      ownerUserId: other.id,
      label: "Other's subscription",
      providerId: TEST_OAUTH_PROVIDER_ID,
      credentialsEncrypted: encryptCredentials({
        kind: "oauth",
        accessToken: "other-token",
        refreshToken: "other-refresh",
        expiresAt: Date.now() + 3_600_000,
      }),
      createdBy: other.id,
    });
    // Provided by members: each member brings their own subscription.
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId,
      label: "Member subscription",
      // A model the subscription's catalog serves: a personal credential only
      // serves a model of its own provider family.
      modelId: TEST_OAUTH_MODEL_ID,
      enabled: true,
    });

    expect(await loadModel(ctx.orgId, model.id, ctx.user.id)).toMatchObject({
      credentialSource: null,
    });
    expect(await subscriptionOf(model.id, other.id)).toMatchObject({ accessToken: "other-token" });
  });

  it("serves a model bound to an organization subscription to a member who owns none", async () => {
    const orgSubscription = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Organization subscription",
      accessToken: "org-token",
      expiresAt: Date.now() + 3_600_000,
    });
    const presetId = await createOrgModel(
      ctx.orgId,
      "Shared",
      TEST_OAUTH_MODEL_ID,
      ctx.user.id,
      orgSubscription.configId!,
    );
    const member = await memberContext(ctx, "member");

    expect(await serve(presetId, member.user.id)).toMatchObject({
      connectionLabel: "Organization subscription",
      subscription: { credentialId: orgSubscription.id, accessToken: "org-token" },
    });
  });

  it("names no connection of an alias", async () => {
    const { configId } = await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: "openai" });
    const row = await seedOrgModel({
      orgId: ctx.orgId,
      configId: configId!,
      label: "House model",
      modelId: "gpt-5.5",
      aliased: true,
      enabled: true,
    });
    expect(await serve(row.id)).toEqual({});
  });

  it("names the API key that serves a gateway turn", async () => {
    const key = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "openai",
      label: "Organization key",
    });
    const presetId = await createOrgModel(ctx.orgId, "GPT", "gpt-5.5", ctx.user.id, key.configId!);

    expect(await serve(presetId)).toEqual({ connectionLabel: "Organization key" });
  });
});

/**
 * `recordChatUsage` — the in-process chat engine's own meter. Its rows must
 * carry the same pricing provenance as the proxy's, and in particular a
 * SUBSCRIPTION turn must not be mislabelled `unpriced`: codex/claude-code
 * presets resolve their rates through `catalogProviderId` (→ openai/anthropic),
 * so the platform prices them at an imputed API-equivalent on purpose.
 */
describe("recordChatUsage — pricing provenance", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    seedTestModelProviders();
    ctx = await createTestContext({ orgSlug: "chatpricing" });
  });

  async function seedSession(id: string): Promise<string> {
    await db.insert(chatSessions).values({ id, orgId: ctx.orgId, userId: ctx.user.id });
    return id;
  }

  function record(
    overrides: Partial<ChatUsageRecord> & Pick<ChatUsageRecord, "chatSessionId">,
  ): ChatUsageRecord {
    return {
      orgId: ctx.orgId,
      userId: ctx.user.id,
      presetId: "preset-chat",
      modelId: "claude-sonnet-4-6",
      apiShape: "anthropic-messages",
      inputTokens: 1_000,
      outputTokens: 500,
      cost: { input: 3, output: 15, cacheRead: 0.3 },
      credentialId: null,
      durationMs: 42,
      ...overrides,
    };
  }

  async function storedRow(chatSessionId: string) {
    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.chatSessionId, chatSessionId));
    return row;
  }

  it("a subscription-backed turn is `priced` — its imputed API-equivalent rates are real rates", async () => {
    const sessionId = await seedSession("chs_pricing_sub");
    await recordChatUsage(record({ chatSessionId: sessionId }));

    const row = await storedRow(sessionId);
    expect(row!.pricingStatus).toBe("priced");
    // And the cost is the imputed equivalent, not zero.
    expect(row!.costUsd).toBeGreaterThan(0);
  });

  it("records the credential that served the turn, kept after that credential is deleted", async () => {
    const sessionId = await seedSession("chs_credential");
    const credentialId = crypto.randomUUID();
    await recordChatUsage(record({ chatSessionId: sessionId, credentialId }));

    expect((await storedRow(sessionId))!.credentialId).toBe(credentialId);
  });

  /** A subscription credential owned by `ownerUserId` (`null`: the organization's). */
  async function seedSubscription(ownerUserId: string | null): Promise<string> {
    const row = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Test OAuth",
      accessToken: "token",
      refreshToken: "test-refresh",
      expiresAt: Date.now() + 3_600_000,
      createdBy: ctx.user.id,
      ownerUserId,
    });
    return row.id;
  }

  it("records a turn on a member's own subscription as that member's spend", async () => {
    const sessionId = await seedSession("chs_user_payer");
    const credentialId = await seedSubscription(ctx.user.id);
    await recordChatUsage(record({ chatSessionId: sessionId, credentialId }));

    const row = await storedRow(sessionId);
    expect(row!.credentialId).toBe(credentialId);
    expect(row!.credentialSource).toBe("user");
    expect(row!.payerUserId).toBe(ctx.user.id);
  });

  it("records a turn on an organization subscription as the organization's spend, with no payer", async () => {
    const sessionId = await seedSession("chs_org_payer");
    const credentialId = await seedSubscription(null);
    await recordChatUsage(record({ chatSessionId: sessionId, credentialId }));

    const row = await storedRow(sessionId);
    expect(row!.credentialId).toBe(credentialId);
    expect(row!.credentialSource).toBe("org");
    expect(row!.payerUserId).toBeNull();
  });

  it("marks a turn on a model with no rates `unpriced` instead of a silent $0", async () => {
    const sessionId = await seedSession("chs_pricing_none");
    await recordChatUsage(record({ chatSessionId: sessionId, cost: null }));

    const row = await storedRow(sessionId);
    expect(row!.pricingStatus).toBe("unpriced");
    expect(row!.costUsd).toBe(0);
  });

  it("marks a cached turn `partial` when the model carries no cache-read rate", async () => {
    const sessionId = await seedSession("chs_pricing_partial");
    await recordChatUsage(
      record({
        chatSessionId: sessionId,
        cacheReadTokens: 800,
        cost: { input: 3, output: 15 },
      }),
    );

    const row = await storedRow(sessionId);
    expect(row!.pricingStatus).toBe("partial");
  });

  it("prices a turn without tier bands at the BASE rate, however large its sum", async () => {
    const sessionId = await seedSession("chs_pricing_tiered");
    await recordChatUsage(
      record({
        chatSessionId: sessionId,
        modelId: "gpt-5.5",
        apiShape: "openai-codex-responses",
        inputTokens: 400_000,
        outputTokens: 20_000,
        // Pi's `openai/gpt-5.5` rate card, copied by hand.
        cost: {
          input: 5,
          output: 30,
          cacheRead: 0.5,
          cacheWrite: 0,
          tiers: [
            { inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 },
          ],
        },
      }),
    );

    // 0.4M×5 + 0.02M×30 = 2 + 0.6 — never the tier's 4 + 0.9.
    expect((await storedRow(sessionId))!.costUsd).toBeCloseTo(2.6, 9);
  });

  /** Haiku-5.5-like card: every rate ×5 above 100k prompt tokens. */
  const TIERED_COST = {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [
      { inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    ],
  };
  /** Two calls: 20k in / 1k out (base), then 30k in + 80k cached / 2k out (tier). */
  const tieredTurn = {
    modelId: "claude-haiku-5-5",
    inputTokens: 50_000,
    outputTokens: 3_000,
    cacheReadTokens: 80_000,
    cacheWriteTokens: 0,
    cost: TIERED_COST,
  };
  const TIER_BAND = {
    input_tokens_above: 100_000,
    input_tokens: 30_000,
    output_tokens: 2_000,
    cache_read_input_tokens: 80_000,
    cache_creation_input_tokens: 0,
  };

  it("prices each call of a turn at its tier from the record's bands", async () => {
    const sessionId = await seedSession("chs_pricing_bands");
    await recordChatUsage(record({ chatSessionId: sessionId, ...tieredTurn, tiers: [TIER_BAND] }));

    // Band at the tier: 0.03M×0.5 + 0.002M×2.5 + 0.08M×0.05 = 0.024.
    // Rest at base:     0.02M×0.1 + 0.001M×0.5               = 0.0025.
    const row = await storedRow(sessionId);
    expect(row!.costUsd).toBeCloseTo(0.0265, 12);
    // The ledger columns stay the turn's totals.
    expect(row!.inputTokens).toBe(50_000);
    expect(row!.cacheReadTokens).toBe(80_000);
  });

  it("drops invalid bands and prices the turn at the base rate", async () => {
    const sessionId = await seedSession("chs_pricing_bad_bands");
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await recordChatUsage(
        record({
          chatSessionId: sessionId,
          ...tieredTurn,
          tiers: [{ ...TIER_BAND, input_tokens: -30_000 }],
        }),
      );
      expect(warn.mock.calls.map(([msg]) => msg)).toContain("usage: malformed tier bands dropped");
    } finally {
      warn.mockRestore();
    }

    // 0.05M×0.1 + 0.003M×0.5 + 0.08M×0.01 = 0.0073.
    expect((await storedRow(sessionId))!.costUsd).toBeCloseTo(0.0073, 12);
  });
});
