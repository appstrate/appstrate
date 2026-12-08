// SPDX-License-Identifier: Apache-2.0

/**
 * `GET`/`PATCH /api/org-packages/{scope}/{name}/settings`: the organization's level of a
 * package's settings, and every space inheriting it (`services/package-settings.ts`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  orgPackageSettings,
  runs,
  spacePackages,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedModelConfigFor,
  seedPackage,
  seedSchedule,
} from "../../helpers/seed.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import { createFakeOrchestrator } from "../../helpers/run-connection-fixtures.ts";
import { getApiKeyAllowedScopes } from "../../../src/lib/permissions.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { createApiKeyCredential } from "../../../src/services/model-providers/credentials.ts";
import { createOrgModel, setDefaultModel } from "../../../src/services/org-models.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { _setOrchestratorForTesting } from "../../../src/services/orchestrator/index.ts";

const app = getTestApp();

const AGENT = "@acme/agent";
const INTEGRATION = "@acme/svc";
const SKILL = "@acme/skill";

const INPUT_SCHEMA = {
  type: "object",
  properties: { topic: { type: "string" }, tone: { type: "string" } },
};

let ctx: TestContext;
let modelA: string;
let modelB: string;

beforeAll(() => _setOrchestratorForTesting(createFakeOrchestrator()));
afterAll(() => _setOrchestratorForTesting(null));

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  const configId = await seedModelConfigFor(ctx.orgId, "openai");
  await createApiKeyCredential({
    mayCreateConfig: true,
    orgId: ctx.orgId,
    userId: ctx.user.id,
    ownerUserId: null,
    label: "Org credential",
    providerId: "openai",
    configId,
    apiKey: "sk-test-not-a-real-key",
  });
  modelA = await createOrgModel(ctx.orgId, "Default", "gpt-5.5", ctx.user.id, configId);
  modelB = await createOrgModel(ctx.orgId, "Org pick", "gpt-5.4", ctx.user.id, configId);
  await setDefaultModel(ctx.orgId, modelA);

  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    draftManifest: {
      name: AGENT,
      version: "0.1.0",
      type: "agent",
      input: { schema: INPUT_SCHEMA },
    },
    draftContent: "Write about {{topic}}.",
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    homeSpaceId: ctx.defaultSpaceId,
    draftManifest: localIntegrationManifest({
      name: INTEGRATION,
      displayName: "Svc",
      description: "A service",
      auths: {
        api: {
          type: "api_key",
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "api_key",
          }),
        },
      },
    }),
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  await seedPackage({
    id: SKILL,
    orgId: ctx.orgId,
    type: "skill",
    homeSpaceId: ctx.defaultSpaceId,
  });
});

const url = (id: string) => `/api/org-packages/${id}/settings`;

function patch(id: string, body: unknown, headers: Record<string, string> = orgOnlyHeaders(ctx)) {
  return app.request(url(id), {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const get = (id: string, headers: Record<string, string> = orgOnlyHeaders(ctx)) =>
  app.request(url(id), { headers });

async function orgRow(id: string) {
  const [row] = await db
    .select()
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, ctx.orgId), eq(orgPackageSettings.packageId, id)));
  return row;
}

async function audits() {
  return db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "package.org_settings_updated"));
}

describe("who writes and reads the organization's level", () => {
  it("lets an owner and an admin write an agent's settings, not a member", async () => {
    expect((await patch(AGENT, { run_size: "s" })).status).toBe(200);
    const admin = await memberContext(ctx, "admin");
    expect((await patch(AGENT, { run_size: "m" }, orgOnlyHeaders(admin))).status).toBe(200);
    const member = await memberContext(ctx, "member", "admin");
    const refused = await patch(AGENT, { run_size: "l" }, orgOnlyHeaders(member));
    expect(refused.status).toBe(403);
    expect((await orgRow(AGENT))?.runSize).toBe("m");
  });

  it("refuses an API key, whatever its scopes", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: [...getApiKeyAllowedScopes()],
    });
    const res = await patch(AGENT, { run_size: "s" }, { Authorization: `Bearer ${key.rawKey}` });
    expect(res.status).toBe(403);
    expect(await orgRow(AGENT)).toBeUndefined();
  });

  it("lets a member who reads the agent in a space read the organization's level", async () => {
    await patch(AGENT, { values: { topic: "org" } });
    const member = await memberContext(ctx, "member", "viewer");
    const res = await get(AGENT, orgOnlyHeaders(member));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      packageId: AGENT,
      modelId: null,
      generation_config: null,
      proxyId: null,
      run_size: null,
      values: { topic: "org" },
      block_user_connections: false,
    });
  });

  it("answers 404 for a skill, an unknown package and another organization's", async () => {
    expect((await get(SKILL)).status).toBe(404);
    expect((await patch(SKILL, {})).status).toBe(404);
    expect((await get("@acme/nothing")).status).toBe(404);
    const other = await createTestContext({ orgSlug: "other" });
    await seedPackage({ id: "@other/agent", orgId: other.orgId, type: "agent" });
    expect((await get("@other/agent")).status).toBe(404);
    expect((await patch("@other/agent", { run_size: "s" })).status).toBe(404);
  });
});

describe("what the organization's level takes", () => {
  it("takes an agent's fields and refuses an integration's", async () => {
    const res = await patch(AGENT, { block_user_connections: true });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("block_user_connections");
  });

  it("takes an integration's flag and refuses an agent's fields", async () => {
    expect((await patch(INTEGRATION, { modelId: modelB })).status).toBe(400);
    const res = await patch(INTEGRATION, { block_user_connections: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { block_user_connections: boolean }).block_user_connections).toBe(
      true,
    );
  });

  it("refuses an unknown field, a wrong type and an unknown model", async () => {
    expect((await patch(AGENT, { bogus: 1 })).status).toBe(400);
    expect((await patch(AGENT, { run_size: "huge" })).status).toBe(400);
    expect((await patch(AGENT, { values: { topic: { nested: true } } })).status).toBe(400);
    expect((await patch(AGENT, { modelId: "no-such-model" })).status).toBe(404);
    expect(await orgRow(AGENT)).toBeUndefined();
  });

  it("merges, audits the change, writes nothing for an identical body and deletes an empty row", async () => {
    await patch(AGENT, { modelId: modelB, run_size: "s" });
    await patch(AGENT, { proxyId: "none" });
    expect(await orgRow(AGENT)).toMatchObject({ modelId: modelB, runSize: "s", proxyId: "none" });
    const written = await audits();
    expect(written).toHaveLength(2);
    expect(written.find((e) => (e.after as Record<string, unknown>).proxyId)).toMatchObject({
      before: { proxyId: null },
      after: { proxyId: "none" },
    });

    const before = (await orgRow(AGENT))!.updatedAt;
    expect((await patch(AGENT, { run_size: "s" })).status).toBe(200);
    expect((await orgRow(AGENT))!.updatedAt).toEqual(before);
    expect(await audits()).toHaveLength(2);

    await patch(AGENT, { modelId: null, run_size: null, proxyId: null });
    expect(await orgRow(AGENT)).toBeUndefined();
    expect(await audits()).toHaveLength(3);
  });

  it("never touches a space's row", async () => {
    await db.update(spacePackages).set({ runSize: "m" }).where(eq(spacePackages.packageId, AGENT));
    await patch(AGENT, { run_size: "s" });
    const [row] = await db
      .select({ runSize: spacePackages.runSize })
      .from(spacePackages)
      .where(eq(spacePackages.packageId, AGENT));
    expect(row?.runSize).toBe("m");
  });
});

describe("every space inherits the organization's level", () => {
  const launch = () =>
    app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });

  async function launchedRun() {
    const res = await launch();
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const [row] = await db.select().from(runs).where(eq(runs.id, id));
    return row!;
  }

  const runConfig = async () => {
    const res = await app.request(
      `/api/spaces/${ctx.defaultSpaceId}/packages/${AGENT}/run-config`,
      { headers: authHeaders(ctx) },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { modelId: string | null; input: { values: unknown } };
  };

  const setSpaceModel = (modelId: string | null) =>
    app.request(`/api/agents/${AGENT}/model`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ modelId }),
    });

  it("launches a run, fires a schedule and answers the run-config with the org's settings", async () => {
    await patch(AGENT, { modelId: modelB, values: { topic: "org", tone: "dry" } });

    const run = await launchedRun();
    expect(run.modelId).toBe(modelB);
    expect(run.input).toMatchObject({ topic: "org", tone: "dry" });

    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      versionOverride: "draft",
    });
    await triggerScheduledRun(schedule.id);
    const [fired] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(fired?.modelId).toBe(modelB);

    expect(await runConfig()).toMatchObject({
      modelId: modelB,
      input: { values: { topic: "org", tone: "dry" } },
    });
  });

  it("lets a space's own value win, and re-inherits when it is cleared", async () => {
    await patch(AGENT, { modelId: modelB, values: { topic: "org" } });
    expect((await setSpaceModel(modelA)).status).toBe(200);
    await app.request(`/api/agents/${AGENT}/input-settings`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ values: { topic: "space" }, locked_fields: [] }),
    });

    expect((await launchedRun()).modelId).toBe(modelA);
    expect(await runConfig()).toMatchObject({
      modelId: modelA,
      input: { values: { topic: "space" } },
    });

    // The space's read names its own value and the inherited one beside it.
    const model = await app.request(`/api/agents/${AGENT}/model`, { headers: authHeaders(ctx) });
    expect(await model.json()).toMatchObject({
      modelId: modelA,
      organization: { modelId: modelB },
    });

    expect((await setSpaceModel(null)).status).toBe(200);
    expect((await launchedRun()).modelId).toBe(modelB);
  });

  it("nulls the organization's pointer when its model is deleted", async () => {
    await patch(AGENT, { modelId: modelB });
    const res = await app.request(`/api/models/${modelB}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBeLessThan(300);
    expect((await orgRow(AGENT))?.modelId ?? null).toBeNull();
  });
});

describe("a block at either level blocks a member's own connection", () => {
  const connect = (member: TestContext) =>
    app.request(`/api/integrations/${INTEGRATION}/auths/api/connect/fields`, {
      method: "POST",
      headers: { ...authHeaders(member), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "secret" } }),
    });

  const connections = () =>
    db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, INTEGRATION));

  it("blocks when the organization blocks, and a space cannot lift it", async () => {
    await patch(INTEGRATION, { block_user_connections: true });
    const member = await memberContext(ctx, "member");
    const res = await connect(member);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("connection_blocked_by_admin");
    expect(await connections()).toHaveLength(0);

    // The space's own flag is off; the detail reports the effective block and its level.
    const detail = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    expect(await detail.json()).toMatchObject({
      block_user_connections: true,
      organization: { block_user_connections: true },
    });
  });

  it("blocks when the space blocks", async () => {
    await app.request(`/api/integrations/${INTEGRATION}/settings`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ block_user_connections: true }),
    });
    const member = await memberContext(ctx, "member");
    expect((await connect(member)).status).toBe(403);

    // Lifted at both levels: the member connects.
    await app.request(`/api/integrations/${INTEGRATION}/settings`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ block_user_connections: false }),
    });
    expect((await connect(member)).status).toBeLessThan(300);
  });
});
