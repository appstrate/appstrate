// SPDX-License-Identifier: Apache-2.0

/**
 * Who pays for a model (#1875, #2451). A model belongs to a configuration, and ONE side
 * of the configuration serves it (`provided_by`): the organization's connections, or the
 * payer's own (none without a payer). Inside that side: subscription before API key, then
 * oldest first; the LLM proxy and an alias never use a subscription. A built-in model is
 * served by the platform key. Pins the pure ranking (`rankCandidates`), the chain in
 * `loadModel`, a run's launch connection in `loadRunModel`, and the `billed_to` listing.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { listPiModels } from "@appstrate/runner-pi/pi-model";
import { modelProviderCredentials, type ModelConfigProvidedBy } from "@appstrate/db/schema";
import type { OrgModelInfo } from "@appstrate/shared-types";
import {
  listOrgModels,
  loadModel,
  loadRunModel,
  requireBoundModel,
  resolveModelCascade,
  setDefaultModel,
} from "../../../src/services/org-models.ts";
import { createOrgModel } from "../../helpers/run-connection-fixtures.ts";
import {
  connectionFitsConfig,
  rankCandidates,
  servesModel,
  type CandidateQuery,
  type ConnectionCandidate,
} from "../../../src/services/model-providers/credential-chain.ts";
import { clearResolvedModelCache } from "../../../src/services/resolved-model-cache.ts";
import {
  liftQuotaSetAside,
  recordQuotaSetAside,
} from "../../../src/services/model-providers/quota-set-aside.ts";
import { getCache } from "../../../src/infra/index.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedModelConfigFor,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  setModelConfigSide,
} from "../../helpers/seed.ts";
import { TEST_OAUTH_MODEL_ID, TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";

getTestApp(); // boots the model and provider registries

beforeAll(() => seedTestModelProviders());
afterAll(() => seedTestModelProviders());

const anthropicIds = listPiModels("anthropic", "anthropic-messages").map((m) => m.id);
const ANTHROPIC_A = anthropicIds[0]!;
const ANTHROPIC_B = anthropicIds[1]!;

const billedTo = (list: OrgModelInfo[], id: string) => list.find((m) => m.id === id)?.billed_to;

describe("rankCandidates — the serving order", () => {
  const at = (day: number) => new Date(`2026-01-${String(day).padStart(2, "0")}`);
  const conn = (
    id: string,
    providerId: string,
    ownerUserId: string | null,
    day: number,
  ): ConnectionCandidate => ({
    id,
    providerId,
    ownerUserId,
    createdAt: at(day),
    suspended: false,
  });
  const query: CandidateQuery = {
    configProviderId: "openai",
    providedBy: "members",
    modelId: TEST_OAUTH_MODEL_ID,
    aliased: false,
    payerUserId: "alice",
  };
  // Created newest-first by rank, so the order cannot come from age.
  const connections = [
    conn("org-key", "openai", null, 1),
    conn("org-sub", TEST_OAUTH_PROVIDER_ID, null, 2),
    conn("alice-key", "openai", "alice", 3),
    conn("alice-sub", TEST_OAUTH_PROVIDER_ID, "alice", 4),
    conn("bob-key", "openai", "bob", 0),
  ];
  const ids = (q: Partial<CandidateQuery>) =>
    rankCandidates(connections, { ...query, ...q }).map((c) => c.id);

  it("serves a members configuration with the payer's own connections only, subscription first", () => {
    expect(ids({})).toEqual(["alice-sub", "alice-key"]);
    expect(ids({ payerUserId: "bob" })).toEqual(["bob-key"]);
  });

  it("serves a members configuration with nothing when no member pays", () => {
    expect(ids({ payerUserId: null })).toEqual([]);
  });

  it("serves an organization configuration with its organization connections only, whoever pays", () => {
    expect(ids({ providedBy: "organization" })).toEqual(["org-sub", "org-key"]);
    expect(ids({ providedBy: "organization", payerUserId: null })).toEqual(["org-sub", "org-key"]);
  });

  it("breaks a tie within a rank by age, oldest first", () => {
    const ranked = rankCandidates(
      [conn("newer", "openai", null, 9), conn("older", "openai", null, 1)],
      { ...query, providedBy: "organization" },
    );
    expect(ranked.map((c) => c.id)).toEqual(["older", "newer"]);
  });

  it("breaks a tie on the creation instant by id, whatever the input order", () => {
    const pair = [conn("b-key", "openai", null, 5), conn("a-key", "openai", null, 5)];
    const q = { ...query, providedBy: "organization" as const };
    expect(rankCandidates(pair, q).map((c) => c.id)).toEqual(["a-key", "b-key"]);
    expect(rankCandidates([...pair].reverse(), q).map((c) => c.id)).toEqual(["a-key", "b-key"]);
  });

  it("never serves an alias with a subscription", () => {
    expect(ids({ providedBy: "organization", aliased: true })).toEqual(["org-key"]);
  });

  it("leaves the subscriptions out for the LLM proxy", () => {
    expect(ids({ viaProxy: true })).toEqual(["alice-key"]);
    expect(ids({ providedBy: "organization", viaProxy: true })).toEqual(["org-key"]);
  });

  it("keeps only connections that serve the model", () => {
    const org = { ...query, providedBy: "organization" as const };
    const ranked = rankCandidates(
      [conn("anthropic", "anthropic", null, 1), conn("openai", "openai", null, 2)],
      { ...org, modelId: "gpt-5.5" },
    );
    expect(ranked.map((c) => c.id)).toEqual(["openai"]);
    // A fixed catalog provider does not serve an id outside its catalog.
    expect(
      rankCandidates([conn("openai", "openai", null, 1)], { ...org, modelId: "nope" }),
    ).toEqual([]);
  });
});

describe("servesModel / connectionFitsConfig", () => {
  it("files a wrapper under its family's configuration, a gateway under its own provider only", () => {
    expect(connectionFitsConfig(TEST_OAUTH_PROVIDER_ID, "openai")).toBe(true);
    expect(connectionFitsConfig("anthropic", "openai")).toBe(false);
    expect(connectionFitsConfig("openai-compatible", "openai-compatible")).toBe(true);
    expect(connectionFitsConfig("openai", "openai-compatible")).toBe(false);
  });

  it("serves any id on a gateway, catalog ids only on a fixed provider", () => {
    expect(servesModel("openai-compatible", "openai-compatible", "anything-at-all")).toBe(true);
    expect(servesModel("anthropic", "anthropic", ANTHROPIC_A)).toBe(true);
    expect(servesModel("anthropic", "anthropic", "claude-not-in-catalog")).toBe(false);
  });
});

describe("model resolution — the configuration's connections", () => {
  let ctx: TestContext;
  let bob: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chainorg" });
    bob = await memberContext(ctx, "member");
  });
  afterAll(() => initSystemModelProviderKeys());

  const anthropicConfig = (side: ModelConfigProvidedBy = "organization") =>
    seedModelConfigFor(ctx.orgId, "anthropic", null, side);
  const openaiConfig = (side: ModelConfigProvidedBy = "organization") =>
    seedModelConfigFor(ctx.orgId, "openai", null, side);

  async function orgAnthropicKey(apiKey = "sk-org") {
    return seedOrgModelProviderKey({
      orgId: ctx.orgId,
      label: "Org Anthropic",
      providerId: "anthropic",
      apiShape: "anthropic-messages",
      apiKey,
      configId: await anthropicConfig(),
    });
  }

  async function personalKey(userId: string, providerId: string, apiKey: string) {
    const row = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      label: `Personal ${apiKey}`,
      providerId,
      apiKey,
      ownerUserId: userId,
    });
    // The seed bypasses the credential service, which clears the cache on every mutation.
    clearResolvedModelCache();
    return row;
  }

  const personalAnthropicKey = (userId: string, apiKey: string) =>
    personalKey(userId, "anthropic", apiKey);

  const anthropicModel = async (
    modelId = ANTHROPIC_A,
    label = "Claude",
    side: ModelConfigProvidedBy = "organization",
  ) => createOrgModel(ctx.orgId, label, modelId, ctx.user.id, await anthropicConfig(side));
  const membersAnthropicModel = (modelId = ANTHROPIC_A, label = "Claude") =>
    anthropicModel(modelId, label, "members");

  const deleteConnection = async (id: string) => {
    await db.delete(modelProviderCredentials).where(eq(modelProviderCredentials.id, id));
    clearResolvedModelCache();
  };

  it("serves an organization configuration with its organization connection, leaving a member's leftover unused", async () => {
    const org = await orgAnthropicKey();
    const model = await anthropicModel();
    await personalAnthropicKey(ctx.user.id, "sk-alice");

    expect(await loadModel(ctx.orgId, model, ctx.user.id)).toMatchObject({
      credentialSource: "org",
      credentialId: org.id,
      apiKey: "sk-org",
    });
    expect(billedTo(await listOrgModels(ctx.orgId, ctx.user.id), model)).toBe("org");
  });

  it("leaves a model of an organization configuration unserved for a member holding only a leftover", async () => {
    const model = await anthropicModel();
    await personalAnthropicKey(ctx.user.id, "sk-alice");

    const resolved = await loadModel(ctx.orgId, model, ctx.user.id);
    expect(resolved).toMatchObject({
      credentialSource: null,
      apiKey: "",
      providedBy: "organization",
    });
    expect(() => requireBoundModel(resolved!, ctx.user.id)).toThrow(/organization connection/);
  });

  it("never serves an aliased model with a personal key", async () => {
    const org = await orgAnthropicKey();
    const alias = await seedOrgModel({
      orgId: ctx.orgId,
      configId: await anthropicConfig(),
      modelId: ANTHROPIC_A,
      label: "Appstrate Medium",
      aliased: true,
    });
    await personalAnthropicKey(ctx.user.id, "sk-alice");

    expect(await loadModel(ctx.orgId, alias.id, ctx.user.id)).toMatchObject({
      credentialSource: "org",
      credentialId: org.id,
      apiKey: "sk-org",
      aliased: true,
    });
    expect(billedTo(await listOrgModels(ctx.orgId, ctx.user.id), alias.id)).toBe("org");
  });

  it("resolves a model unserved for a member without a key, and on the member's own key once they add one", async () => {
    const model = await membersAnthropicModel();

    const without = await loadModel(ctx.orgId, model, bob.user.id);
    expect(without).toMatchObject({ credentialSource: null, apiKey: "", providerId: "anthropic" });
    expect(without!.credentialId).toBeUndefined();

    await personalAnthropicKey(bob.user.id, "sk-bob");
    expect(await loadModel(ctx.orgId, model, bob.user.id)).toMatchObject({
      credentialSource: "user",
      apiKey: "sk-bob",
    });
  });

  it("refuses an unserved model as a spend with 409 model_credential_required", async () => {
    const model = await membersAnthropicModel();
    const resolved = await loadModel(ctx.orgId, model, bob.user.id);
    const refusal = (payer: string | null) => {
      try {
        requireBoundModel(resolved!, payer);
      } catch (err) {
        return err as ApiError;
      }
      throw new Error("not refused");
    };

    // With a payer, and with none (schedule, API key, end user); the wording is the next test's.
    for (const payer of [bob.user.id, null]) {
      const err = refusal(payer);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 409, code: "model_credential_required" });
    }
  });

  it("words the unserved refusal for each side, with and without a payer", async () => {
    const detail = (model: Parameters<typeof requireBoundModel>[0], payer: string | null) => {
      try {
        requireBoundModel(model, payer);
      } catch (err) {
        return (err as ApiError).message;
      }
      throw new Error("not refused");
    };
    const model = await anthropicModel();
    const organization = (await loadModel(ctx.orgId, model, bob.user.id))!;
    // No connection yet: the configuration turns to the members.
    await setModelConfigSide(await anthropicConfig(), "members");
    const members = (await loadModel(ctx.orgId, model, bob.user.id))!;
    expect([organization.providedBy, members.providedBy]).toEqual(["organization", "members"]);
    const orgDetail = `No organization connection serves model '${organization.label}': ask an administrator to connect the organization to this model's configuration.`;

    expect(detail(organization, bob.user.id)).toBe(orgDetail);
    expect(detail(organization, null)).toBe(orgDetail);
    expect(detail(members, bob.user.id)).toBe(
      `Model '${members.label}' is provided by each member's own connection, and you have none: add yours under Settings › Me here › My model keys.`,
    );
    expect(detail(members, null)).toBe(
      `Model '${members.label}' is provided by each member's own connection, and this call has no member to pay for it (a schedule, an API key, an end user or a delegated token): pick a model the organization provides.`,
    );
  });

  it("gives each of two members their own connection when they resolve the same model concurrently", async () => {
    const model = await membersAnthropicModel();
    await personalAnthropicKey(ctx.user.id, "sk-alice");
    await personalAnthropicKey(bob.user.id, "sk-bob");

    // Cold cache, then warm, in both orders: a shared entry would hand one
    // member's decrypted key to the other.
    for (let round = 0; round < 3; round++) {
      const [alice, bobResolved] = await Promise.all([
        loadModel(ctx.orgId, model, ctx.user.id),
        loadModel(ctx.orgId, model, bob.user.id),
      ]);
      expect(alice!.apiKey).toBe("sk-alice");
      expect(bobResolved!.apiKey).toBe("sk-bob");

      const [bobAgain, aliceAgain] = await Promise.all([
        loadModel(ctx.orgId, model, bob.user.id),
        loadModel(ctx.orgId, model, ctx.user.id),
      ]);
      expect(bobAgain!.apiKey).toBe("sk-bob");
      expect(aliceAgain!.apiKey).toBe("sk-alice");
    }
  });

  it("serves a system model with the platform key, even to a holder of a personal key of its family", async () => {
    initSystemModelProviderKeys([
      {
        id: "sys-anthropic",
        providerId: "anthropic",
        apiKey: "sk-system",
        models: [{ id: "sys-claude", modelId: ANTHROPIC_A }],
      },
    ]);
    await personalAnthropicKey(ctx.user.id, "sk-alice");

    for (const payer of [ctx.user.id, bob.user.id]) {
      expect(await loadModel(ctx.orgId, "sys-claude", payer)).toMatchObject({
        credentialSource: "system",
        apiKey: "sk-system",
      });
    }
  });

  it("resolves no system model the operator disabled, named directly or by a run", async () => {
    initSystemModelProviderKeys([
      {
        id: "sys-anthropic",
        providerId: "anthropic",
        apiKey: "sk-system",
        models: [
          { id: "sys-off", modelId: ANTHROPIC_A, enabled: false },
          { id: "sys-on", modelId: ANTHROPIC_B, isDefault: true },
        ],
      },
    ]);

    expect(await loadModel(ctx.orgId, "sys-off", ctx.user.id)).toBeNull();
    expect(
      await loadRunModel(ctx.orgId, "sys-off", { credentialId: null, payerUserId: null }),
    ).toBeNull();
    // Skipped like a disabled row: the next model serves, and the caller is told which one was not.
    expect(
      await resolveModelCascade(ctx.orgId, "@chainorg/agent", ["sys-off"], ctx.user.id),
    ).toMatchObject({ model: { aliasId: "sys-on" }, unavailableModelId: "sys-off" });
  });

  it("serves a model of an organization subscription's configuration to every caller", async () => {
    const subscription = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Org subscription",
      accessToken: "org-subscription-token",
    });
    const id = await createOrgModel(
      ctx.orgId,
      "Subscription",
      TEST_OAUTH_MODEL_ID,
      ctx.user.id,
      subscription.configId!,
    );

    // A member, and a call with no payer (schedule, API key), spend the organization's.
    for (const payer of [bob.user.id, null]) {
      expect(await loadModel(ctx.orgId, id, payer)).toMatchObject({
        credentialSource: "org",
        credentialId: subscription.id,
        apiKey: "org-subscription-token",
      });
    }
  });

  it("lists a model of a configuration without connections with no payer", async () => {
    const id = await anthropicModel();

    expect((await listOrgModels(ctx.orgId, null)).find((m) => m.id === id)).toMatchObject({
      config_id: await anthropicConfig(),
      providerId: "anthropic",
      needs_reconnection: false,
      billed_to: null,
    });
  });

  it("names the payer side per caller in billed_to", async () => {
    await orgAnthropicKey();
    const withOrg = await anthropicModel(ANTHROPIC_A, "With org");
    const gatewayConfig = await seedModelConfigFor(
      ctx.orgId,
      "openai-compatible",
      "https://gateway.example.test/v1",
      "members",
    );
    const personalOnly = await createOrgModel(
      ctx.orgId,
      "Personal only",
      "any-gateway-model",
      ctx.user.id,
      gatewayConfig,
    );
    await personalAnthropicKey(ctx.user.id, "sk-alice");
    await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "openai-compatible",
      label: "Alice gateway",
      apiKey: "sk-alice-gw",
      ownerUserId: ctx.user.id,
      configId: gatewayConfig,
    });
    clearResolvedModelCache();

    const forAlice = await listOrgModels(ctx.orgId, ctx.user.id);
    // An organization configuration is the organization's, whatever Alice holds of it.
    expect(billedTo(forAlice, withOrg)).toBe("org");
    expect(billedTo(forAlice, personalOnly)).toBe("user");

    const forBob = await listOrgModels(ctx.orgId, bob.user.id);
    expect(billedTo(forBob, withOrg)).toBe("org");
    expect(billedTo(forBob, personalOnly)).toBeNull();

    const forNobody = await listOrgModels(ctx.orgId, null);
    expect(billedTo(forNobody, withOrg)).toBe("org");
    expect(billedTo(forNobody, personalOnly)).toBeNull();
  });

  it("a run's personal connection keeps serving it after the payer adds a subscription", async () => {
    const model = await createOrgModel(
      ctx.orgId,
      "GPT",
      TEST_OAUTH_MODEL_ID,
      ctx.user.id,
      await openaiConfig("members"),
    );
    const mine = await personalKey(ctx.user.id, "openai", "sk-alice");
    const subscription = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Alice's subscription",
      ownerUserId: ctx.user.id,
    });
    clearResolvedModelCache();

    // The chain now prefers the subscription; the run launched before it keeps its connection.
    expect(await loadModel(ctx.orgId, model, ctx.user.id)).toMatchObject({
      credentialId: subscription.id,
    });
    expect(
      await loadRunModel(ctx.orgId, model, { credentialId: mine.id, payerUserId: ctx.user.id }),
    ).toMatchObject({
      credentialSource: "user",
      credentialId: mine.id,
      apiKey: "sk-alice",
    });
  });

  it("a run's personal connection serves only the payer the run recorded", async () => {
    const model = await membersAnthropicModel();
    const mine = await personalAnthropicKey(ctx.user.id, "sk-alice");

    expect(
      await loadRunModel(ctx.orgId, model, { credentialId: mine.id, payerUserId: bob.user.id }),
    ).toBeNull();
  });

  it("a run whose launch connection is gone is served as the model is now, by the organization only", async () => {
    const org = await orgAnthropicKey();
    const model = await anthropicModel();
    const unservedModel = await anthropicModel(ANTHROPIC_B, "Claude B");
    await deleteConnection(org.id);
    initSystemModelProviderKeys([
      {
        id: "sys-anthropic",
        providerId: "anthropic",
        apiKey: "sk-system",
        models: [{ id: "sys-claude", modelId: ANTHROPIC_A }],
      },
    ]);
    // The launching member and another member hold keys of the configuration.
    await personalAnthropicKey(ctx.user.id, "sk-alice");
    await personalAnthropicKey(bob.user.id, "sk-bob");

    for (const id of [model, unservedModel]) {
      const resolved = await loadRunModel(ctx.orgId, id, {
        credentialId: null,
        payerUserId: ctx.user.id,
      });
      expect(resolved).toMatchObject({ credentialSource: null, apiKey: "" });
      const thrown = (() => {
        try {
          requireBoundModel(resolved!, null);
        } catch (err) {
          return err;
        }
      })();
      expect((thrown as ApiError).code).toBe("model_credential_required");
    }

    expect(
      await loadRunModel(ctx.orgId, "sys-claude", { credentialId: null, payerUserId: ctx.user.id }),
    ).toMatchObject({ credentialSource: "system" });

    // An organization connection id resolves the model as it is now, too.
    const fresh = await orgAnthropicKey("sk-org-2");
    clearResolvedModelCache();
    expect(
      await loadRunModel(ctx.orgId, model, { credentialId: fresh.id, payerUserId: ctx.user.id }),
    ).toMatchObject({ credentialId: fresh.id, apiKey: "sk-org-2" });
  });

  it("a personal connection whose key is not in the keyring is skipped for the member's next one", async () => {
    const model = await membersAnthropicModel();
    const mine = await personalAnthropicKey(ctx.user.id, "sk-alice");
    // Sealed under a key id this process does not hold.
    const [version, , payload] = mine.credentialsEncrypted.split(":");
    await db
      .update(modelProviderCredentials)
      .set({ credentialsEncrypted: `${version}:unknown-kid:${payload}` })
      .where(eq(modelProviderCredentials.id, mine.id));
    const next = await personalAnthropicKey(ctx.user.id, "sk-alice-next");

    expect(await loadModel(ctx.orgId, model, ctx.user.id)).toMatchObject({
      credentialSource: "user",
      credentialId: next.id,
      apiKey: "sk-alice-next",
    });
    expect(billedTo(await listOrgModels(ctx.orgId, ctx.user.id), model)).toBe("user");
  });
});

/** An organization configuration served by a subscription then a key, and one model of it. */
async function subscriptionThenKey(ctx: TestContext) {
  const configId = await seedModelConfigFor(ctx.orgId, "openai", null, "organization");
  const subscription = await seedOrgModelProviderOAuth({
    orgId: ctx.orgId,
    providerId: TEST_OAUTH_PROVIDER_ID,
    label: "Subscription",
    accessToken: "subscription-token",
    configId,
  });
  const key = await seedOrgModelProviderKey({
    orgId: ctx.orgId,
    providerId: "openai",
    label: "Key",
    apiKey: "sk-org",
    configId,
  });
  const model = await createOrgModel(ctx.orgId, "GPT", TEST_OAUTH_MODEL_ID, ctx.user.id, configId);
  return { subscription, key, model };
}

describe("model resolution — a suspended connection", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "suspendorg" });
  });

  const setSuspended = async (id: string, suspended: boolean) => {
    await db
      .update(modelProviderCredentials)
      .set({ suspended })
      .where(eq(modelProviderCredentials.id, id));
    clearResolvedModelCache();
  };

  it("is skipped for the next connection, and serves again once resumed", async () => {
    const { subscription, key, model } = await subscriptionThenKey(ctx);
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: subscription.id,
    });

    await setSuspended(subscription.id, true);
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: key.id,
      apiKey: "sk-org",
    });
    expect(billedTo(await listOrgModels(ctx.orgId, null), model)).toBe("org");

    await setSuspended(subscription.id, false);
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: subscription.id,
    });
  });

  it("leaves the model unserved when every connection is suspended, without calling it dead", async () => {
    const { subscription, key, model } = await subscriptionThenKey(ctx);
    await setSuspended(subscription.id, true);
    await setSuspended(key.id, true);

    const unserved = await loadModel(ctx.orgId, model, null);
    expect(unserved).toMatchObject({ credentialSource: null, apiKey: "" });
    // The refusal says to resume, not to connect.
    expect(() => requireBoundModel(unserved!, null)).toThrow(/is suspended.*resume it/);
    const listed = (await listOrgModels(ctx.orgId, null)).find((m) => m.id === model);
    expect(listed).toMatchObject({ billed_to: null, needs_reconnection: false });
  });

  it("ends a run launched on a personal connection its owner then suspends", async () => {
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic", null, "members");
    const model = await createOrgModel(ctx.orgId, "Claude", ANTHROPIC_A, ctx.user.id, configId);
    const mine = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "anthropic",
      apiKey: "sk-alice",
      ownerUserId: ctx.user.id,
      configId,
    });
    const run = { credentialId: mine.id, payerUserId: ctx.user.id };
    clearResolvedModelCache();
    expect(await loadRunModel(ctx.orgId, model, run)).toMatchObject({ credentialId: mine.id });

    await setSuspended(mine.id, true);
    expect(await loadRunModel(ctx.orgId, model, run)).toBeNull();
  });
});

describe("model resolution — a connection whose quota is exhausted", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "quotaorg" });
  });

  const exhaust = (
    credentialId: string,
    scope: "connection" | "model" = "connection",
    modelId = TEST_OAUTH_MODEL_ID,
  ) =>
    recordQuotaSetAside({ orgId: ctx.orgId, credentialId }, modelId, {
      until: Date.now() + 3_600_000,
      scope,
    });

  // Each a day younger than the last: the ranking is by age.
  let day = 0;
  const key = (apiKey: string, configId: string, ownerUserId?: string) =>
    seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "anthropic",
      apiKey,
      configId,
      ownerUserId,
      createdAt: new Date(Date.UTC(2026, 0, ++day)),
    });

  /** How many times `act` read a connection's set-aside. */
  async function setAsideReads(act: () => Promise<unknown>): Promise<number> {
    const get = spyOn(await getCache(), "get");
    try {
      await act();
      return get.mock.calls.filter(([k]) => k.startsWith("quota-set-aside:")).length;
    } finally {
      get.mockRestore();
    }
  }

  it("yields to the next connection, and serves again once a call to it succeeds", async () => {
    const { subscription, key: next, model } = await subscriptionThenKey(ctx);
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: subscription.id,
    });

    await exhaust(subscription.id);
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: next.id,
      apiKey: "sk-org",
      credentialSource: "org",
    });

    await liftQuotaSetAside(
      { orgId: ctx.orgId, credentialId: subscription.id },
      TEST_OAUTH_MODEL_ID,
    );
    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: subscription.id,
    });
  });

  it("still serves with the first connection when every one is exhausted", async () => {
    const { subscription, key: next, model } = await subscriptionThenKey(ctx);
    await exhaust(subscription.id);
    await exhaust(next.id);

    expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
      credentialId: subscription.id,
    });
    const listed = (await listOrgModels(ctx.orgId, null)).find((m) => m.id === model);
    expect(listed).toMatchObject({ billed_to: "org", needs_reconnection: false });
    await setDefaultModel(ctx.orgId, model);
  });

  it("still serves when no other connection can", async () => {
    const { subscription, key: next, model } = await subscriptionThenKey(ctx);
    const update = (set: Partial<typeof modelProviderCredentials.$inferInsert>) =>
      db
        .update(modelProviderCredentials)
        .set(set)
        .where(eq(modelProviderCredentials.id, next.id))
        .then(clearResolvedModelCache);
    await exhaust(subscription.id);
    const expectServed = async () => {
      expect(await loadModel(ctx.orgId, model, null)).toMatchObject({
        credentialId: subscription.id,
      });
      const listed = (await listOrgModels(ctx.orgId, null)).find((m) => m.id === model);
      expect(listed).toMatchObject({ billed_to: "org", needs_reconnection: false });
    };

    await update({ suspended: true });
    await expectServed();
    await update({ suspended: false, needsReconnection: true });
    await expectServed();
    // A key id this process does not hold is a 503 only for a connection the call needs.
    const [version, , payload] = next.credentialsEncrypted.split(":");
    await update({
      needsReconnection: false,
      credentialsEncrypted: `${version}:unknown-kid:${payload}`,
    });
    await expectServed();
  });

  it("yields for the exhausted model only, when the limit is the model's", async () => {
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic", null, "organization");
    const first = await key("sk-first", configId);
    const second = await key("sk-second", configId);
    const modelA = await createOrgModel(ctx.orgId, "A", ANTHROPIC_A, ctx.user.id, configId);
    const modelB = await createOrgModel(ctx.orgId, "B", ANTHROPIC_B, ctx.user.id, configId);

    await exhaust(first.id, "model", ANTHROPIC_A);

    expect((await loadModel(ctx.orgId, modelA, null))?.credentialId).toBe(second.id);
    expect((await loadModel(ctx.orgId, modelB, null))?.credentialId).toBe(first.id);
  });

  it("never crosses to another payer", async () => {
    const bob = await memberContext(ctx, "member");
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic", null, "members");
    const model = await createOrgModel(ctx.orgId, "Claude", ANTHROPIC_A, ctx.user.id, configId);
    const mine = await key("sk-alice", configId, ctx.user.id);
    const theirs = await key("sk-bob", configId, bob.user.id);
    await key("sk-org", configId);

    await exhaust(mine.id, "connection", ANTHROPIC_A);
    expect(await loadModel(ctx.orgId, model, ctx.user.id)).toMatchObject({
      credentialId: mine.id,
      credentialSource: "user",
    });

    const spare = await key("sk-alice-2", configId, ctx.user.id);
    clearResolvedModelCache();
    expect((await loadModel(ctx.orgId, model, ctx.user.id))?.credentialId).toBe(spare.id);
    expect((await loadModel(ctx.orgId, model, bob.user.id))?.credentialId).toBe(theirs.id);
    // The run launched on it keeps it to its end.
    const run = { credentialId: mine.id, payerUserId: ctx.user.id };
    expect((await loadRunModel(ctx.orgId, model, run))?.credentialId).toBe(mine.id);
  });

  it("reads a set-aside only to choose, and once per connection in a listing", async () => {
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic", null, "organization");
    await key("sk-first", configId);
    const model = await createOrgModel(ctx.orgId, "A", ANTHROPIC_A, ctx.user.id, configId);
    await createOrgModel(ctx.orgId, "B", ANTHROPIC_B, ctx.user.id, configId);
    const resolve = () => loadModel(ctx.orgId, model, null);

    expect(await setAsideReads(resolve)).toBe(0);
    await key("sk-second", configId);
    clearResolvedModelCache();
    expect(await setAsideReads(resolve)).toBe(1);
    expect(await setAsideReads(() => listOrgModels(ctx.orgId, null))).toBe(1);
  });
});
