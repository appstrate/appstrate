// SPDX-License-Identifier: Apache-2.0

/**
 * Whose connection a run spends (#1875, #2451).
 *
 * The payer is the run's user when the run was not triggered by an API key.
 * A model belongs to a configuration, provided by the organization or by its
 * members: the organization's connections serve it for everyone, or each payer's
 * own personal connection serves it for that payer alone. A built-in model is served by the platform key. An API-key
 * run has no payer and spends only organization connections. A model with no
 * usable connection for its payer is refused at kickoff
 * (`model_credential_required`).
 *
 * The sidecar OAuth door serves an organization credential to every run pinned
 * to it, and a personal one only to runs its owner pays: the same pin that gates
 * the run, plus the payer check.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  modelConfigs,
  modelProviderCredentials,
  orgModels,
  runs,
  type ModelConfigProvidedBy,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedModelConfigFor,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedRun,
} from "../../helpers/seed.ts";
import {
  createFakeOrchestrator,
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { createApiKeyCredential } from "../../../src/services/model-providers/credentials.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { createOrgModel, loadModel, setDefaultModel } from "../../../src/services/org-models.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { clearResolvedModelCache } from "../../../src/services/resolved-model-cache.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import type { AppstrateModule, BeforeUsageParams, ModuleInitContext } from "@appstrate/core/module";
import { _setOrchestratorForTesting } from "../../../src/services/orchestrator/index.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import { TEST_OAUTH_MODEL_ID } from "../../helpers/test-oauth-provider.ts";

const app = getTestApp();

const postInline = (headers: Record<string, string>, modelId?: string) =>
  app.request("/api/runs/inline", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      manifest: inlineAgentManifest(),
      prompt: "do the thing",
      ...(modelId ? { modelId } : {}),
    }),
  });

/**
 * Set the side a configuration is provided by behind the service's back (it refuses the switch
 * while connections of the side it leaves exist): the state 0062 leaves.
 */
async function forceSide(configId: string, providedBy: ModelConfigProvidedBy): Promise<void> {
  await db.update(modelConfigs).set({ providedBy }).where(eq(modelConfigs.id, configId));
  clearResolvedModelCache();
}

describe("run payer — personal model credentials", () => {
  let ctx: TestContext;

  beforeAll(() => {
    _setOrchestratorForTesting(createFakeOrchestrator());
  });

  afterAll(() => {
    _setOrchestratorForTesting(null);
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "payer-cred" });
  });

  afterEach(waitForRunPipelineSettled);

  /** The openai configuration every model of this suite belongs to, `providedBy` when created. */
  const openaiConfig = (providedBy: ModelConfigProvidedBy = "organization") =>
    seedModelConfigFor(ctx.orgId, "openai", null, providedBy);

  /** An org-default `gpt-5.5` served by an organization key. Returns the connection id. */
  async function seedOrgDefault(): Promise<string> {
    const configId = await openaiConfig();
    const credentialId = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "openai",
      apiKey: "sk-org-test-key",
      configId,
    });
    const modelDbId = await createOrgModel(ctx.orgId, "Team GPT", "gpt-5.5", ctx.user.id, configId);
    await setDefaultModel(ctx.orgId, modelDbId);
    return credentialId;
  }

  /** A `gpt-5.5` model of a configuration provided by members: each payer brings their own. */
  async function seedPersonalOnlyModel(): Promise<string> {
    return createOrgModel(
      ctx.orgId,
      "Shared GPT",
      "gpt-5.5",
      ctx.user.id,
      await openaiConfig("members"),
    );
  }

  /** A personal openai API-key connection held by `ownerId`. */
  async function seedPersonalKey(ownerId: string, label: string): Promise<string> {
    const row = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      createdBy: ownerId,
      ownerUserId: ownerId,
      label,
      providerId: "openai",
      apiKey: `sk-personal-${label}`,
    });
    return row.id;
  }

  /**
   * Launch an inline run as `launchHeaders` and return the `model_credential_id`
   * it stamped, read back as `readHeaders` (a key may launch but not read).
   */
  async function launchedCredentialId(
    launchHeaders: Record<string, string>,
    readHeaders: Record<string, string> = launchHeaders,
  ): Promise<string | null> {
    const res = await postInline(launchHeaders);
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const detail = await app.request(`/api/runs/${id}`, { headers: readHeaders });
    expect(detail.status).toBe(200);
    return ((await detail.json()) as { modelCredentialId: string | null }).modelCredentialId;
  }

  /** Launch an inline run and read its row: the payer and source are stored, not on the wire. */
  async function launchedRun(launchHeaders: Record<string, string>, modelId?: string) {
    const res = await postInline(launchHeaders, modelId);
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const [row] = await db.select().from(runs).where(eq(runs.id, id));
    return row!;
  }

  it("a member's run on a configuration provided by the organization spends the organization key, never their leftover personal one", async () => {
    const orgCredentialId = await seedOrgDefault();
    const member = await memberContext(ctx, "member", "builder");
    // Joins the organization's configuration directly: the leftover 0062 reports.
    await seedPersonalKey(member.user.id, "member-key");

    const run = await launchedRun(authHeaders(member));
    expect(run.modelCredentialId).toBe(orgCredentialId);
    expect(run.modelSource).toBe("org");
    expect(run.payerUserId).toBeNull();
  });

  it("the org owner without a personal key still runs on the org credential", async () => {
    const orgCredentialId = await seedOrgDefault();

    expect(await launchedCredentialId(authHeaders(ctx))).toBe(orgCredentialId);
  });

  it("an API-key run spends the org credential, never a personal one", async () => {
    const orgCredentialId = await seedOrgDefault();
    const member = await memberContext(ctx, "member", "builder");
    await seedPersonalKey(member.user.id, "member-key");
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: member.user.id,
      scopes: ["agents:write", "agents:run"],
    });

    expect(
      await launchedCredentialId({ Authorization: `Bearer ${key.rawKey}` }, authHeaders(ctx)),
    ).toBe(orgCredentialId);
  });

  it("refuses a run on a model without org connection when the payer has no personal key", async () => {
    const modelDbId = await seedPersonalOnlyModel();
    const member = await memberContext(ctx, "member", "builder");

    const res = await postInline(authHeaders(member), modelDbId);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("model_credential_required");
  });

  it("serves a model without org connection through the payer's personal key", async () => {
    const modelDbId = await seedPersonalOnlyModel();
    const member = await memberContext(ctx, "member", "builder");
    const personalId = await seedPersonalKey(member.user.id, "member-key");

    const run = await launchedRun(authHeaders(member), modelDbId);
    expect(run.modelCredentialId).toBe(personalId);
    expect(run.modelSource).toBe("user");
    expect(run.payerUserId).toBe(member.user.id);
  });

  it("keeps the payer of a run whose personal credential is deleted afterwards", async () => {
    const modelDbId = await seedPersonalOnlyModel();
    const member = await memberContext(ctx, "member", "builder");
    const personalId = await seedPersonalKey(member.user.id, "member-key");
    const launched = await launchedRun(authHeaders(member), modelDbId);
    expect(launched.modelCredentialId).toBe(personalId);

    const deleted = await app.request(`/api/model-provider-credentials/${personalId}`, {
      method: "DELETE",
      headers: authHeaders(member),
    });
    expect(deleted.status).toBe(204);

    const [after] = await db.select().from(runs).where(eq(runs.id, launched.id));
    expect(after!.modelCredentialId).toBeNull();
    expect(after!.payerUserId).toBe(member.user.id);
  });

  it("serves a personal OAuth credential only to runs its owner pays", async () => {
    const member = await memberContext(ctx, "member", "builder");
    const agentId = `@${ctx.org.slug}/payer-agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const oauth = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    await db
      .update(modelProviderCredentials)
      .set({ ownerUserId: ctx.user.id })
      .where(eq(modelProviderCredentials.id, oauth.id));
    await forceSide(oauth.configId!, "members");

    const pinnedRun = (userId: string) =>
      seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId,
        modelSource: "user",
        payerUserId: userId,
        status: "running",
        modelCredentialId: oauth.id,
      });
    const tokenOf = async (userId: string) => signRunToken((await pinnedRun(userId)).id);
    const read = (token: string) =>
      app.request(`/internal/oauth-token/${oauth.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

    try {
      expect((await read(await tokenOf(member.user.id))).status).toBe(403);
      expect((await read(await tokenOf(ctx.user.id))).status).toBe(200);
    } finally {
      // The door serves only runs still `running`; settle them so the afterEach
      // pipeline wait sees every run terminal.
      await db.update(runs).set({ status: "success" }).where(eq(runs.modelCredentialId, oauth.id));
    }
  });

  it("refuses a personal credential to a run that recorded no payer, even when its user owns the credential", async () => {
    const agentId = `@${ctx.org.slug}/nopayer-agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const oauth = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    await db
      .update(modelProviderCredentials)
      .set({ ownerUserId: ctx.user.id })
      .where(eq(modelProviderCredentials.id, oauth.id));
    await forceSide(oauth.configId!, "members");
    const run = await seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      payerUserId: null,
      status: "running",
      modelCredentialId: oauth.id,
    });
    const token = await signRunToken(run.id);

    try {
      const res = await app.request(`/internal/oauth-token/${oauth.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    } finally {
      await db.update(runs).set({ status: "success" }).where(eq(runs.modelCredentialId, oauth.id));
    }
  });

  it("serves an organization subscription to every run pinned to it, with no payer, until its configuration is provided by members", async () => {
    const member = await memberContext(ctx, "member", "builder");
    const agentId = `@${ctx.org.slug}/org-subscription-agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const oauth = await seedOrgModelProviderOAuth({ orgId: ctx.orgId, createdBy: ctx.user.id });
    // A run on an organization credential records no payer, whoever launched it.
    const tokenOf = async (userId: string | null) =>
      signRunToken(
        (
          await seedRun({
            packageId: agentId,
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            userId,
            payerUserId: null,
            modelSource: "org",
            status: "running",
            modelCredentialId: oauth.id,
          })
        ).id,
      );
    const read = (token: string) =>
      app.request(`/internal/oauth-token/${oauth.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

    try {
      // A schedule or an API key launches with no user at all.
      const unattended = await tokenOf(null);
      expect((await read(unattended)).status).toBe(200);
      expect((await read(await tokenOf(member.user.id))).status).toBe(200);

      await forceSide(oauth.configId!, "members");
      const refused = await read(unattended);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "model_config_provided_by_members",
      );
    } finally {
      await db.update(runs).set({ status: "success" }).where(eq(runs.modelCredentialId, oauth.id));
    }
  });

  it("pins a run an API key launches, for itself or for an end user, to the organization subscription of its model, and the door serves it", async () => {
    const agentId = `@${ctx.org.slug}/subscribed-agent`;
    await seedAgent({
      id: agentId,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: { name: agentId, version: "0.1.0", type: "agent", description: "Subscribed" },
      draftContent: "Say hello.",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, agentId);
    const oauth = await seedOrgModelProviderOAuth({ orgId: ctx.orgId, createdBy: ctx.user.id });
    // The key's creator holds a personal subscription that would rank first for them:
    // a call no member pays never spends it.
    await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      ownerUserId: ctx.user.id,
    });
    const modelDbId = await createOrgModel(
      ctx.orgId,
      "Team plan",
      TEST_OAUTH_MODEL_ID,
      ctx.user.id,
      oauth.configId!,
    );
    await setDefaultModel(ctx.orgId, modelDbId);
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["agents:write", "agents:run"],
    });
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });

    const actors: Record<string, string>[] = [{}, { "Appstrate-User": endUser.id }];
    for (const actor of actors) {
      const res = await app.request(`/api/agents/${agentId}/run?version=draft`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key.rawKey}`,
          "Content-Type": "application/json",
          ...actor,
        },
        body: JSON.stringify({}),
      });
      expect(res.status, await res.clone().text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      await waitForRunPipelineSettled();

      const [row] = await db.select().from(runs).where(eq(runs.id, id));
      expect(row).toMatchObject({
        modelCredentialId: oauth.id,
        modelSource: "org",
        payerUserId: null,
        inferenceRoute: "sidecar",
      });
      // Without an isolating orchestrator an OAuth run ends at boot; the door
      // serves a run still running, so it is asked as one.
      await db.update(runs).set({ status: "running" }).where(eq(runs.id, id));
      const door = await app.request(`/internal/oauth-token/${oauth.id}`, {
        headers: { Authorization: `Bearer ${await signRunToken(id)}` },
      });
      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, id));
      expect(door.status).toBe(200);
    }
  });

  it("stops the sidecar's door on a personal subscription for its owner's pinned run once its configuration is provided by the organization", async () => {
    const agentId = `@${ctx.org.slug}/door-agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const oauth = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    await db
      .update(modelProviderCredentials)
      .set({ ownerUserId: ctx.user.id })
      .where(eq(modelProviderCredentials.id, oauth.id));
    await forceSide(oauth.configId!, "members");
    const run = await seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      modelSource: "user",
      payerUserId: ctx.user.id,
      status: "running",
      modelCredentialId: oauth.id,
    });
    const token = await signRunToken(run.id);
    const read = () =>
      app.request(`/internal/oauth-token/${oauth.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

    try {
      expect((await read()).status).toBe(200);
      await forceSide(oauth.configId!, "organization");
      const refused = await read();
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "model_config_provided_by_organization",
      );
    } finally {
      await db.update(runs).set({ status: "success" }).where(eq(runs.modelCredentialId, oauth.id));
    }
  });

  // ── the other doors ───────────────────────────────────────

  it("lists billed_to per caller: the organization on its configuration, the member's own key on a members one, nobody else there", async () => {
    await seedOrgDefault();
    const [withOrg] = await db
      .select({ id: orgModels.id })
      .from(orgModels)
      .where(eq(orgModels.orgId, ctx.orgId));
    const withOrgId = withOrg!.id;
    // A second configuration, provided by members.
    const anthropicConfig = await seedModelConfigFor(ctx.orgId, "anthropic", null, "members");
    const personalOnlyId = await createOrgModel(
      ctx.orgId,
      "Claude",
      "claude-sonnet-4-5",
      ctx.user.id,
      anthropicConfig,
    );
    const member = await memberContext(ctx, "member", "builder");
    await seedPersonalKey(member.user.id, "member-key");
    await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      createdBy: member.user.id,
      ownerUserId: member.user.id,
      label: "member-claude",
      providerId: "anthropic",
      apiKey: "sk-ant-personal",
      configId: anthropicConfig,
    });
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: member.user.id,
      scopes: ["models:read"],
    });

    const billedTo = async (headers: Record<string, string>) => {
      const res = await app.request("/api/models", { headers });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: { id: string; billed_to: string | null }[] };
      const of = (id: string) => data.find((m) => m.id === id)?.billed_to;
      return { withOrg: of(withOrgId), personalOnly: of(personalOnlyId) };
    };

    expect(await billedTo(authHeaders(member))).toEqual({ withOrg: "org", personalOnly: "user" });
    expect(await billedTo(authHeaders(ctx))).toEqual({ withOrg: "org", personalOnly: null });
    expect(await billedTo({ Authorization: `Bearer ${key.rawKey}` })).toEqual({
      withOrg: "org",
      personalOnly: null,
    });
  });

  it("refuses to discover another member's personal credential as absent", async () => {
    const member = await memberContext(ctx, "member", "builder");
    const personalId = await seedPersonalKey(member.user.id, "member-key");

    const res = await app.request("/api/model-provider-credentials/discover", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: personalId }),
    });
    expect(res.status).toBe(404);
  });
});

describe("run admission — the credential a run spends is the one admitted", () => {
  const SYSTEM_MODEL = "sys-admission-gpt";
  let ctx: TestContext;
  let member: TestContext;
  let personalId: string;

  function fakeInitCtx(): ModuleInitContext {
    return {
      redisUrl: null,
      appUrl: "http://localhost:3000",
      getSendMail: async () => async () => {},
      getOrgOwnerEmails: async () => [],
      getOrgMembers: async () => [],
      getOrgName: async () => null,
      services: {} as ModuleInitContext["services"],
    };
  }

  /** A gate whose `beforeUsage` runs `beforeAdmit` and then admits the run. */
  function gateModule(
    beforeAdmit: () => Promise<void>,
    calls: BeforeUsageParams[],
  ): AppstrateModule {
    return {
      manifest: { id: "test-admission-gate", name: "Gate", version: "0.0.0" },
      async init() {},
      hooks: {
        beforeUsage: async (params) => {
          calls.push(params);
          await beforeAdmit();
          return null;
        },
      },
    };
  }

  async function launchAsMember(modelId: string) {
    return app.request("/api/runs/inline", {
      method: "POST",
      headers: { ...authHeaders(member), "Content-Type": "application/json" },
      body: JSON.stringify({
        manifest: inlineAgentManifest(),
        prompt: "do the thing",
        modelId,
      }),
    });
  }

  /** A model of the configuration provided by members (`beforeEach` created it): the member's personal key serves it. */
  async function seedPersonalOnlyModel(): Promise<string> {
    return createOrgModel(
      ctx.orgId,
      "Shared GPT",
      "gpt-5.5",
      ctx.user.id,
      await seedModelConfigFor(ctx.orgId, "openai"),
    );
  }

  const stampedCredentials = () =>
    db
      .select({ modelCredentialId: runs.modelCredentialId })
      .from(runs)
      .where(eq(runs.orgId, ctx.orgId));

  beforeAll(() => {
    _setOrchestratorForTesting(createFakeOrchestrator());
  });

  beforeEach(async () => {
    await truncateAll();
    resetModules();
    ctx = await createTestContext({ orgSlug: "admission-race" });
    member = await memberContext(ctx, "member", "builder");
    // The system key of the family, and the member's own key of the same family.
    initSystemModelProviderKeys([
      {
        id: "sys-openai-admission",
        providerId: "openai",
        apiKey: "sk-system",
        models: [{ id: SYSTEM_MODEL, modelId: TEST_OAUTH_MODEL_ID }],
      },
    ]);
    personalId = (
      await seedOrgModelProviderKey({
        orgId: ctx.orgId,
        createdBy: member.user.id,
        ownerUserId: member.user.id,
        label: "member-key",
        providerId: "openai",
        apiKey: "sk-personal-member",
      })
    ).id;
  });

  afterEach(waitForRunPipelineSettled);

  afterAll(async () => {
    _setOrchestratorForTesting(null);
    resetModules();
    initSystemModelProviderKeys([]);
    await restoreDiscoveredModules();
  });

  it("spends the credential resolved once and admitted, even when the gate changes what a second resolution would pick", async () => {
    // The model is served by the member's personal key.
    const orgModelId = await seedPersonalOnlyModel();
    const calls: BeforeUsageParams[] = [];
    await loadModulesFromInstances(
      [
        gateModule(async () => {
          // The configuration turns to the organization's side while the gate runs.
          // A second resolution after this point would find nothing.
          await forceSide(await seedModelConfigFor(ctx.orgId, "openai"), "organization");
        }, calls),
      ],
      fakeInitCtx(),
    );

    const res = await launchAsMember(orgModelId);

    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ credentialSource: "user" });
    // The run spends the personal key admitted at the gate.
    expect(await stampedCredentials()).toEqual([{ modelCredentialId: personalId }]);
    // Discrimination: a fresh resolution after the gate finds no credential at all.
    clearResolvedModelCache();
    const resolvedAfterGate = await loadModel(ctx.orgId, orgModelId, member.user.id);
    expect(resolvedAfterGate?.credentialSource).toBeNull();
  });

  it("admits the run on the member's personal key when the gate removes nothing (control)", async () => {
    const orgModelId = await seedPersonalOnlyModel();
    const calls: BeforeUsageParams[] = [];
    await loadModulesFromInstances([gateModule(async () => {}, calls)], fakeInitCtx());

    const res = await launchAsMember(orgModelId);

    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ credentialSource: "user" });
    expect(await stampedCredentials()).toEqual([{ modelCredentialId: personalId }]);
  });

  it("admits a model of a configuration provided by the organization on the org credential and a built-in one on the platform key, though the member holds a personal key", async () => {
    const configId = await seedModelConfigFor(ctx.orgId, "openai");
    // The member's key stays behind as a leftover of the organization's side.
    await forceSide(configId, "organization");
    const orgCredentialId = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label: "Org key",
      providerId: "openai",
      apiKey: "sk-org-admission",
      configId,
    });
    const boundModelId = await createOrgModel(
      ctx.orgId,
      "Team GPT",
      "gpt-5.5",
      ctx.user.id,
      configId,
    );
    const calls: BeforeUsageParams[] = [];
    await loadModulesFromInstances([gateModule(async () => {}, calls)], fakeInitCtx());

    expect((await launchAsMember(boundModelId)).status).toBe(201);
    expect((await launchAsMember(SYSTEM_MODEL)).status).toBe(201);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ credentialSource: "org" });
    expect(calls[1]).toMatchObject({ credentialSource: "system" });
    const stamped = (await stampedCredentials()).map((r) => r.modelCredentialId);
    expect(stamped.sort()).toEqual([orgCredentialId, null].sort());
    expect(stamped).not.toContain(personalId);
  });
});
