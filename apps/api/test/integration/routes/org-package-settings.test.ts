// SPDX-License-Identifier: Apache-2.0

/**
 * `GET`/`PATCH /api/org-packages/{scope}/{name}/settings`: the organization's level of a
 * package's settings, and every space inheriting it (`services/package-settings.ts`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { WorkloadSpec } from "@appstrate/core/platform-types";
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
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedModelConfigFor,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpaceGrant,
  seedSpaceMember,
  seedSpacePackage,
  seedUnreachableSpace,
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
import { createOrgProxy } from "../../../src/services/org-proxies.ts";
import { usableInSpace } from "../../../src/services/connection-reach.ts";
import { ensurePersonalSpaceFor } from "../../../src/services/spaces.ts";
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

// The agent workloads launched, to read the resources a run size gave them.
const workloads: WorkloadSpec[] = [];
beforeAll(() => {
  const fake = createFakeOrchestrator();
  _setOrchestratorForTesting({
    ...fake,
    createWorkload: (spec, boundary) => {
      workloads.push(spec);
      return fake.createWorkload(spec, boundary);
    },
  });
});
afterAll(() => _setOrchestratorForTesting(null));

beforeEach(async () => {
  await truncateAll();
  workloads.length = 0;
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
      overrides: { model: [], proxy: [], run_size: [], block_user_connections: [], values: {} },
    });
  });

  it("answers 404 to a caller who runs the agent without reading it", async () => {
    const runner = await memberHolding(ctx, ["agents:run", "runs:read"]);
    expect((await get(AGENT, orgOnlyHeaders(runner))).status).toBe(404);
    const reader = await memberHolding(ctx, ["agents:read"]);
    expect((await get(AGENT, orgOnlyHeaders(reader))).status).toBe(200);
  });

  it("sees a package homed in another member's personal space only where it is placed", async () => {
    const personal = "@acme/personal";
    await seedAgent({
      id: personal,
      orgId: ctx.orgId,
      homeSpaceId: await seedUnreachableSpace(ctx.orgId),
    });
    const admin = await memberContext(ctx, "admin");
    for (const caller of [ctx, admin]) {
      expect((await get(personal, orgOnlyHeaders(caller))).status).toBe(404);
      expect((await patch(personal, { run_size: "s" }, orgOnlyHeaders(caller))).status).toBe(404);
    }
    expect(await orgRow(personal)).toBeUndefined();

    // Placed in a team space they read: the organization's row governs it there, so they see
    // and clear it, whoever wrote it.
    await seedSpacePackage(ctx.defaultSpaceId, personal);
    expect((await patch(personal, { run_size: "s" }, orgOnlyHeaders(admin))).status).toBe(200);
    expect((await get(personal)).status).toBe(200);
    expect((await patch(personal, { run_size: null })).status).toBe(200);
    expect(await orgRow(personal)).toBeUndefined();

    // Its owner configures it from its home.
    const own = "@acme/own";
    const space = await ensurePersonalSpaceFor(ctx.orgId, admin.user.id);
    await seedAgent({ id: own, orgId: ctx.orgId, homeSpaceId: space.id });
    expect((await patch(own, { run_size: "s" }, orgOnlyHeaders(admin))).status).toBe(200);
    expect((await get(own)).status).toBe(404);
  });

  it("lets an admin configure a package homed in a private team space they are no member of", async () => {
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team", visibility: "private" });
    const teamAgent = "@acme/team";
    await seedAgent({ id: teamAgent, orgId: ctx.orgId, homeSpaceId: team.id });
    const admin = await memberContext(ctx, "admin");
    expect((await get(teamAgent, orgOnlyHeaders(admin))).status).toBe(200);
    expect((await patch(teamAgent, { run_size: "s" }, orgOnlyHeaders(admin))).status).toBe(200);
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
    expect((await patch(AGENT, { modelId: "" })).status).toBe(400);
    expect((await patch(AGENT, { proxyId: "" })).status).toBe(400);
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

  it("leaves no row and no event for a body changing nothing on a package with no row", async () => {
    for (const body of [{}, { run_size: null }, { values: {} }]) {
      expect((await patch(AGENT, body)).status).toBe(200);
      expect(await orgRow(AGENT)).toBeUndefined();
    }
    expect(await audits()).toHaveLength(0);
  });

  it("keeps both of two first writes landing together", async () => {
    const [first, second] = await Promise.all([
      patch(AGENT, { run_size: "s" }),
      patch(AGENT, { values: { topic: "both" } }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await orgRow(AGENT)).toMatchObject({ runSize: "s", inputValues: { topic: "both" } });
    expect(await audits()).toHaveLength(2);
  });

  it("audits the names of the input fields that changed, never their values", async () => {
    await patch(AGENT, { values: { topic: "secret topic", tone: "dry" } });
    await patch(AGENT, { values: { topic: "secret topic", tone: "warm" }, run_size: "s" });
    const events = await audits();
    expect(events).toHaveLength(2);
    const updated = events.find((e) => (e.after as Record<string, unknown>).runSize)!;
    const created = events.find((e) => e !== updated)!;
    expect(created).toMatchObject({ before: null, after: { values: ["tone", "topic"] } });
    expect(updated).toMatchObject({
      before: { runSize: null },
      after: { runSize: "s", values: ["tone"] },
    });
    expect(JSON.stringify([created, updated])).not.toContain("secret topic");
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

  const setSpaceModel = (modelId: string | null, generation?: { reasoning_level: string }) =>
    app.request(`/api/agents/${AGENT}/model`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ modelId, generation }),
    });

  /** The agent workload of the run, once the launch has created it. */
  async function agentWorkload(runId: string) {
    for (let i = 0; i < 200; i++) {
      const spec = workloads.find((w) => w.runId === runId && w.role === "agent");
      if (spec) return spec;
      await Bun.sleep(10);
    }
    throw new Error(`no agent workload for ${runId}`);
  }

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

  it("launches with the organization's proxy, run size and generation settings", async () => {
    const proxyId = await createOrgProxy(
      ctx.orgId,
      "Org proxy",
      "http://proxy.example.com:3128",
      ctx.user.id,
    );
    const res = await patch(AGENT, {
      modelId: modelB,
      generation_config: { reasoning_level: "low" },
      proxyId,
      run_size: "s",
    });
    expect(res.status, await res.clone().text()).toBe(200);

    const run = await launchedRun();
    expect(run.modelId).toBe(modelB);
    expect(run.proxyLabel).toBe("Org proxy");
    expect(run.generationConfig).toEqual({ reasoning_level: "low" });
    expect((await agentWorkload(run.id)).resources).toEqual({
      memoryBytes: 1024 * 1024 * 1024,
      nanoCpus: 1_000_000_000,
    });
  });

  it("merges input values field by field at launch", async () => {
    await patch(AGENT, { values: { topic: "org", tone: "dry" } });
    const put = await app.request(`/api/agents/${AGENT}/input-settings`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ values: { topic: "space" }, locked_fields: [] }),
    });
    expect(put.status).toBe(200);
    expect((await launchedRun()).input).toEqual({ topic: "space", tone: "dry" });
  });

  it("refuses generation settings a space naming no model would never apply", async () => {
    await patch(AGENT, { modelId: modelB });
    const model = await setSpaceModel(null, { reasoning_level: "low" });
    expect(model.status).toBe(400);
    expect(await model.json()).toMatchObject({ code: "invalid_request", param: "generation" });

    const placement = await app.request(`/api/spaces/${ctx.defaultSpaceId}/packages/${AGENT}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ generation_config: { reasoning_level: "low" } }),
    });
    expect(placement.status).toBe(400);
    expect(await placement.json()).toMatchObject({
      code: "invalid_request",
      param: "generation_config",
    });
    const [row] = await db
      .select({ generationConfig: spacePackages.generationConfig })
      .from(spacePackages)
      .where(eq(spacePackages.packageId, AGENT));
    expect(row?.generationConfig ?? null).toBeNull();

    // Naming a model here makes them the space's; clearing it hands them back to the organization.
    expect((await setSpaceModel(modelA, { reasoning_level: "low" })).status).toBe(200);
    expect((await setSpaceModel(null)).status).toBe(200);
    const [cleared] = await db
      .select({ generationConfig: spacePackages.generationConfig })
      .from(spacePackages)
      .where(eq(spacePackages.packageId, AGENT));
    expect(cleared?.generationConfig ?? null).toBeNull();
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

  it("nulls the organization's pointer when its model is deleted, and deletes a row left empty", async () => {
    const OTHER = "@acme/other";
    await seedAgent({ id: OTHER, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    await patch(AGENT, { modelId: modelB, run_size: "s" });
    await patch(OTHER, { modelId: modelB });
    const res = await app.request(`/api/models/${modelB}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBeLessThan(300);
    expect(await orgRow(AGENT)).toMatchObject({ modelId: null, runSize: "s" });
    expect(await orgRow(OTHER)).toBeUndefined();
  });

  it("nulls the organization's pointer when its proxy is deleted, and deletes a row left empty", async () => {
    const OTHER = "@acme/other";
    await seedAgent({ id: OTHER, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    const proxyId = await createOrgProxy(
      ctx.orgId,
      "Gone",
      "http://proxy.example.com:3128",
      ctx.user.id,
    );
    await patch(AGENT, { proxyId, values: { topic: "kept" } });
    await patch(OTHER, { proxyId });
    const res = await app.request(`/api/proxies/${proxyId}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBeLessThan(300);
    expect(await orgRow(AGENT)).toMatchObject({ proxyId: null, inputValues: { topic: "kept" } });
    expect(await orgRow(OTHER)).toBeUndefined();
  });

  it("clears the organization's rows inside the transaction deleting a model's configuration", async () => {
    const OTHER = "@acme/other";
    await seedAgent({ id: OTHER, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic");
    const modelC = await createOrgModel(ctx.orgId, "Doomed", "claude-x", ctx.user.id, configId);
    await patch(AGENT, { modelId: modelC, run_size: "s" });
    await patch(OTHER, { modelId: modelC });
    const res = await app.request(`/api/model-configs/${configId}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    expect(await orgRow(AGENT)).toMatchObject({ modelId: null, runSize: "s" });
    expect(await orgRow(OTHER)).toBeUndefined();
  });

  it("keeps the organization's generation settings when its model's configuration is deleted, for the org-wide default", async () => {
    const configId = await seedModelConfigFor(ctx.orgId, "anthropic");
    const modelC = await createOrgModel(
      ctx.orgId,
      "Doomed",
      "claude-sonnet-4-5",
      ctx.user.id,
      configId,
    );
    const res = await patch(AGENT, {
      modelId: modelC,
      generation_config: { reasoning_level: "low" },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const deleted = await app.request(`/api/model-configs/${configId}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    expect(await orgRow(AGENT)).toMatchObject({
      modelId: null,
      generationConfig: { reasoning_level: "low" },
    });

    // No level names a model: the generation settings go with the org-wide default, as a
    // space's own do.
    const run = await launchedRun();
    expect(run.modelId).toBe(modelA);
    expect(run.generationConfig).toEqual({ reasoning_level: "low" });
  });
});

describe("a block at either level blocks a member's own connection", () => {
  const connect = (member: TestContext, spaceId = ctx.defaultSpaceId) =>
    app.request(`/api/integrations/${INTEGRATION}/auths/api/connect/fields`, {
      method: "POST",
      headers: {
        ...authHeaders(member, { "X-Space-Id": spaceId }),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ credentials: { api_key: "secret" } }),
    });

  /** `connect` refused with the block of `level`. */
  async function expectBlocked(res: Response, level: "space" | "organization") {
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe("connection_blocked_by_admin");
    expect(body.detail).toContain(level === "space" ? "this space" : "the organization");
  }

  /** An org-scoped connection of `owner`'s, made in `originSpaceId`. */
  async function ownConnection(owner: TestContext, originSpaceId: string): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: "api",
        accountId: `acct-${owner.user.id}`,
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId,
        userId: owner.user.id,
        credentialsEncrypted: "x",
        label: "Own",
      })
      .returning({ id: integrationConnections.id });
    return row!.id;
  }

  const share = (owner: TestContext, connectionId: string, from: string, into: string) =>
    app.request(`/api/integrations/${INTEGRATION}/connections/${connectionId}/shares/${into}`, {
      method: "PUT",
      headers: authHeaders(owner, { "X-Space-Id": from }),
    });

  /** The spaces `owner`'s connection is offered to be shared into, listed from `from`. */
  async function shareableSpaces(owner: TestContext, connectionId: string, from: string) {
    const res = await app.request(`/api/integrations/${INTEGRATION}/connections`, {
      headers: authHeaders(owner, { "X-Space-Id": from }),
    });
    const { data } = (await res.json()) as {
      data: { id: string; shareable_spaces?: { id: string }[] }[];
    };
    return (data.find((row) => row.id === connectionId)?.shareable_spaces ?? []).map((s) => s.id);
  }

  /** A team space placing the integration, where `member` holds `role`. */
  async function teamSpace(member: TestContext, role: "admin" | "builder"): Promise<string> {
    const team = await seedSpace({ orgId: ctx.orgId, name: `Team ${role}` });
    await seedSpacePackage(team.id, INTEGRATION);
    await seedSpaceMember({ spaceId: team.id, userId: member.user.id, presetRole: role });
    return team.id;
  }

  const connections = () =>
    db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, INTEGRATION));

  const setSpaceBlock = (block: boolean) =>
    app.request(`/api/integrations/${INTEGRATION}/settings`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ block_user_connections: block }),
    });

  it("blocks when the organization blocks, and a space cannot lift it", async () => {
    await patch(INTEGRATION, { block_user_connections: true });
    expect((await setSpaceBlock(false)).status).toBe(200);
    const [own] = await db
      .select({ block: spacePackages.blockUserConnections })
      .from(spacePackages)
      .where(eq(spacePackages.packageId, INTEGRATION));
    expect(own?.block).toBe(false);
    const member = await memberContext(ctx, "member");
    const res = await connect(member);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("connection_blocked_by_admin");
    expect(await connections()).toHaveLength(0);

    // Each level's own flag: the space's off, the organization's on.
    const detail = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    expect(await detail.json()).toMatchObject({
      block_user_connections: false,
      organization: { block_user_connections: true },
    });
    const list = await app.request(`/api/integrations?id=${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    expect(((await list.json()) as { data: unknown[] }).data[0]).toMatchObject({
      block_user_connections: false,
      organization: { block_user_connections: true },
    });
  });

  it("holds the organization's block for a member administering their own personal space", async () => {
    const member = await memberContext(ctx, "member");
    const personal = await ensurePersonalSpaceFor(ctx.orgId, member.user.id);
    await seedSpacePackage(personal.id, INTEGRATION);
    // The personal space's own block is lifted by its administrator, the member.
    await seedSpacePackage(personal.id, INTEGRATION, { blockUserConnections: true });
    expect((await connect(member, personal.id)).status).toBeLessThan(300);

    await seedSpacePackage(personal.id, INTEGRATION, { blockUserConnections: false });
    await patch(INTEGRATION, { block_user_connections: true });
    await expectBlocked(await connect(member, personal.id), "organization");

    // Nor may they share their own connection into a team space they administer.
    const team = await teamSpace(member, "admin");
    const own = await ownConnection(member, personal.id);
    expect(await shareableSpaces(member, own, personal.id)).not.toContain(team);
    const res = await share(member, own, personal.id, team);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe("connection_blocked_by_admin");
    expect(body.detail).toContain("org-integrations:configure");
  });

  it("holds the organization's block for a team space's builder", async () => {
    const member = await memberContext(ctx, "member");
    const team = await teamSpace(member, "builder");
    await patch(INTEGRATION, { block_user_connections: true });
    await expectBlocked(await connect(member, team), "organization");
  });

  it("lets an organization administrator connect and share under the organization's block", async () => {
    await patch(INTEGRATION, { block_user_connections: true });
    const admin = await memberContext(ctx, "admin");
    expect((await connect(admin)).status).toBeLessThan(300);

    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    await seedSpacePackage(team.id, INTEGRATION);
    const own = await ownConnection(ctx, ctx.defaultSpaceId);
    expect(await shareableSpaces(ctx, own, ctx.defaultSpaceId)).toContain(team.id);
    expect((await share(ctx, own, ctx.defaultSpaceId, team.id)).status).toBeLessThan(300);
  });

  it("blocks when the space blocks, except for who configures the space", async () => {
    await setSpaceBlock(true);
    const member = await memberContext(ctx, "member");
    await expectBlocked(await connect(member), "space");
    const spaceAdmin = await memberContext(ctx, "member", "admin");
    expect((await connect(spaceAdmin)).status).toBeLessThan(300);

    // Lifted at both levels: the member connects.
    await setSpaceBlock(false);
    expect((await connect(member)).status).toBeLessThan(300);
  });

  it("keeps a member's existing own connection from binding in another space", async () => {
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    await seedSpacePackage(team.id, INTEGRATION);
    const member = await memberContext(ctx, "member");
    await db.insert(integrationConnections).values({
      integrationId: INTEGRATION,
      authKey: "api",
      accountId: "acct-own",
      orgId: ctx.orgId,
      spaceId: null,
      originSpaceId: ctx.defaultSpaceId,
      userId: member.user.id,
      credentialsEncrypted: "x",
      label: "Own",
    });
    const bindable = async (spaceId: string) =>
      (
        await db
          .select({ id: integrationConnections.id })
          .from(integrationConnections)
          .where(usableInSpace(spaceId, { type: "user", id: member.user.id }))
      ).length;

    expect(await bindable(team.id)).toBe(1);
    await patch(INTEGRATION, { block_user_connections: true });
    expect(await bindable(team.id)).toBe(0);
    // Made in the default space, it passed that space's gate: it still binds there.
    expect(await bindable(ctx.defaultSpaceId)).toBe(1);
  });
});

interface Override {
  id: string;
  name: string;
  value: unknown;
  can_reset: boolean;
}
interface Overrides {
  model: Override[];
  proxy: Override[];
  run_size: Override[];
  block_user_connections: Override[];
  values: Record<string, Override[]>;
}

async function overridesOf(id: string, caller: TestContext = ctx): Promise<Overrides> {
  const res = await get(id, orgOnlyHeaders(caller));
  expect(res.status).toBe(200);
  return ((await res.json()) as { overrides: Overrides }).overrides;
}

/** A space's entry in `overrides`: its own value, and whether the caller may reset it. */
const named = (space: { id: string; name: string }, value: unknown, canReset = true) => ({
  id: space.id,
  name: space.name,
  value,
  can_reset: canReset,
});
const inputs = (values: Record<string, unknown>, locked: string[] = []) => ({ values, locked });

describe("the spaces keeping their own value", () => {
  it("lists, per setting, the spaces whose own row sets it, by name, enabled or not", async () => {
    const ventes = await seedSpace({ orgId: ctx.orgId, name: "Ventes" });
    const achats = await seedSpace({ orgId: ctx.orgId, name: "Achats" });
    await seedSpacePackage(ventes.id, AGENT, {
      modelId: modelB,
      runSize: "s",
      inputSettings: inputs({ tone: "dry" }),
    });
    await seedSpacePackage(achats.id, AGENT, {
      enabled: false,
      proxyId: "none",
      inputSettings: inputs({ tone: "warm", topic: "buying" }),
    });
    await seedSpacePackage(ventes.id, INTEGRATION, { blockUserConnections: true });
    // The organization setting a value of its own changes nothing.
    await patch(AGENT, { modelId: modelA });

    expect(await overridesOf(AGENT)).toEqual({
      model: [named(ventes, modelB)],
      proxy: [named(achats, "none")],
      run_size: [named(ventes, "s")],
      block_user_connections: [],
      values: {
        tone: [named(achats, "warm"), named(ventes, "dry")],
        topic: [named(achats, "buying")],
      },
    });
    expect(await overridesOf(INTEGRATION)).toEqual({
      model: [],
      proxy: [],
      run_size: [],
      block_user_connections: [named(ventes, true)],
      values: {},
    });
  });

  it("names only the spaces where the caller reads the package's type", async () => {
    const ventes = await seedSpace({ orgId: ctx.orgId, name: "Ventes", visibility: "private" });
    const achats = await seedSpace({ orgId: ctx.orgId, name: "Achats", visibility: "private" });
    const runOnly = await seedSpace({ orgId: ctx.orgId, name: "Run only", visibility: "private" });
    for (const space of [ventes, achats, runOnly]) {
      await seedSpacePackage(space.id, AGENT, { runSize: "s" });
    }
    const member = await memberContext(ctx, "member", "viewer");
    await seedSpaceMember({ spaceId: achats.id, userId: member.user.id, presetRole: "viewer" });
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: runOnly.id,
      userId: member.user.id,
      permissions: ["agents:run"],
    });
    // Another member's personal space is named to its owner alone.
    const other = await memberContext(ctx, "member");
    const personal = await ensurePersonalSpaceFor(ctx.orgId, other.user.id);
    await seedSpacePackage(personal.id, AGENT, { runSize: "m" });

    // A viewer reads the value it cannot reset.
    expect((await overridesOf(AGENT, member)).run_size).toEqual([named(achats, "s", false)]);
    const admin = await memberContext(ctx, "admin");
    for (const caller of [ctx, admin]) {
      expect((await overridesOf(AGENT, caller)).run_size).toEqual([
        named(achats, "s"),
        named(runOnly, "s"),
        named(ventes, "s"),
      ]);
    }
    expect((await overridesOf(AGENT, other)).run_size).toEqual([named(personal, "m")]);
  });

  it("answers the same overrides to a write", async () => {
    const ventes = await seedSpace({ orgId: ctx.orgId, name: "Ventes" });
    await seedSpacePackage(ventes.id, AGENT, {
      modelId: modelB,
      inputSettings: inputs({ topic: "sales" }),
    });
    const res = await patch(AGENT, { run_size: "m", values: { topic: "org" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run_size: string; overrides: Overrides };
    expect(body.run_size).toBe("m");
    expect(body.overrides).toEqual(await overridesOf(AGENT));
    expect(body.overrides).toMatchObject({
      model: [named(ventes, modelB)],
      values: { topic: [named(ventes, "sales")] },
    });
  });
});

describe("returning spaces to the organization's value", () => {
  const reset = (
    id: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = orgOnlyHeaders(ctx),
  ) =>
    app.request(`${url(id)}/reset`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  async function spaceRow(spaceId: string, packageId = AGENT) {
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, packageId)));
    return row!;
  }

  const auditsOf = (action: string) =>
    db.select().from(auditEvents).where(eq(auditEvents.action, action));

  let ventes: { id: string; name: string };
  let achats: { id: string; name: string };
  beforeEach(async () => {
    ventes = await seedSpace({ orgId: ctx.orgId, name: "Ventes" });
    achats = await seedSpace({ orgId: ctx.orgId, name: "Achats" });
    await seedSpacePackage(ctx.defaultSpaceId, AGENT, {
      modelId: modelA,
      generationConfig: { reasoning_level: "low" },
      proxyId: "none",
      runSize: "s",
      inputSettings: inputs({ topic: "space", tone: "dry" }, ["tone"]),
    });
    await seedSpacePackage(ventes.id, AGENT, {
      modelId: modelA,
      runSize: "m",
      inputSettings: inputs({ topic: "sales" }),
    });
    await seedSpacePackage(achats.id, AGENT, { enabled: false });
    await seedSpacePackage(ventes.id, INTEGRATION, { blockUserConnections: true });
    await patch(AGENT, { modelId: modelB, values: { topic: "org" } });
  });

  it("clears the model with its generation settings, and the space's read inherits", async () => {
    const res = await reset(AGENT, { setting: "model", space_ids: [ctx.defaultSpaceId] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { modelId: string; overrides: Overrides };
    expect(body.modelId).toBe(modelB);
    expect(body.overrides.model).toEqual([named(ventes, modelA)]);
    expect(body.overrides.run_size.map((space) => space.id)).toContain(ctx.defaultSpaceId);

    expect(await spaceRow(ctx.defaultSpaceId)).toMatchObject({
      modelId: null,
      generationConfig: null,
      proxyId: "none",
      runSize: "s",
    });
    const model = await app.request(`/api/agents/${AGENT}/model`, { headers: authHeaders(ctx) });
    expect(await model.json()).toEqual({
      modelId: null,
      generation: null,
      organization: { modelId: modelB, generation: null },
    });
  });

  it("clears the proxy and the run size of every space named", async () => {
    const proxy = await reset(AGENT, { setting: "proxy", space_ids: [ctx.defaultSpaceId] });
    expect(((await proxy.json()) as { overrides: Overrides }).overrides.proxy).toEqual([]);
    const size = await reset(AGENT, {
      setting: "run_size",
      space_ids: [ventes.id, ctx.defaultSpaceId],
    });
    expect(size.status).toBe(200);
    expect(((await size.json()) as { overrides: Overrides }).overrides.run_size).toEqual([]);
    for (const spaceId of [ventes.id, ctx.defaultSpaceId]) {
      expect(await spaceRow(spaceId)).toMatchObject({ proxyId: null, runSize: null });
    }
    expect((await spaceRow(ventes.id)).modelId).toBe(modelA);
  });

  it("removes one input value, keeps the others and the locks, and the field inherits", async () => {
    const res = await reset(AGENT, {
      setting: "value",
      field: "topic",
      space_ids: [ctx.defaultSpaceId, ventes.id],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { overrides: Overrides }).overrides.values).toEqual({
      tone: [named({ id: ctx.defaultSpaceId, name: "Default" }, "dry")],
    });
    expect((await spaceRow(ctx.defaultSpaceId)).inputSettings).toEqual(
      inputs({ tone: "dry" }, ["tone"]),
    );
    expect((await spaceRow(ventes.id)).inputSettings).toEqual(inputs({}));
    const config = await app.request(`/api/spaces/${ventes.id}/packages/${AGENT}/run-config`, {
      headers: authHeaders(ctx),
    });
    expect(((await config.json()) as { input: { values: unknown } }).input.values).toEqual({
      topic: "org",
    });
  });

  it("lifts a space's own block on an integration", async () => {
    const res = await reset(INTEGRATION, {
      setting: "block_user_connections",
      space_ids: [ventes.id],
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { overrides: Overrides }).overrides.block_user_connections,
    ).toEqual([]);
    expect((await spaceRow(ventes.id, INTEGRATION)).blockUserConnections).toBe(false);
  });

  it("audits each space written as its own door does, and leaves a space keeping no value as is", async () => {
    const before = await spaceRow(achats.id);
    const res = await reset(AGENT, {
      setting: "run_size",
      space_ids: [ventes.id, achats.id, ctx.defaultSpaceId],
    });
    expect(res.status).toBe(200);
    expect(await spaceRow(achats.id)).toEqual(before);
    const events = await auditsOf("agent.run_size_updated");
    expect(
      events
        .map(({ spaceId, resourceType, resourceId, after }) => ({
          spaceId,
          resourceType,
          resourceId,
          after,
        }))
        .sort((a, b) => a.spaceId!.localeCompare(b.spaceId!)),
    ).toEqual(
      [ventes.id, ctx.defaultSpaceId].sort().map((spaceId) => ({
        spaceId,
        resourceType: "agent",
        resourceId: AGENT,
        after: { runSize: null },
      })),
    );

    // Again: every space now inherits, so nothing is written and nothing audited.
    expect((await reset(AGENT, { setting: "run_size", space_ids: [ventes.id] })).status).toBe(200);
    expect(await auditsOf("agent.run_size_updated")).toHaveLength(2);

    await reset(AGENT, { setting: "value", field: "topic", space_ids: [ctx.defaultSpaceId] });
    await reset(INTEGRATION, { setting: "block_user_connections", space_ids: [ventes.id] });
    await reset(AGENT, { setting: "model", space_ids: [ventes.id] });
    expect((await auditsOf("agent.input_settings_updated"))[0]).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      after: { locked: ["tone"] },
    });
    expect((await auditsOf("integration.block_user_connections.updated"))[0]).toMatchObject({
      spaceId: ventes.id,
      resourceType: "integration",
      after: { blocked: false },
    });
    expect((await auditsOf("agent.model_updated"))[0]).toMatchObject({
      spaceId: ventes.id,
      after: { modelId: null, generation: null },
    });
  });

  it("refuses the whole request for one space the caller does not configure, writing nothing", async () => {
    const member = await memberContext(ctx, "member", "admin");
    await seedSpaceMember({ spaceId: ventes.id, userId: member.user.id, presetRole: "viewer" });
    expect((await overridesOf(AGENT, member)).run_size).toEqual([
      named({ id: ctx.defaultSpaceId, name: "Default" }, "s"),
      named(ventes, "m", false),
    ]);

    const res = await reset(
      AGENT,
      { setting: "run_size", space_ids: [ctx.defaultSpaceId, ventes.id] },
      orgOnlyHeaders(member),
    );
    expect(res.status).toBe(403);
    expect((await spaceRow(ctx.defaultSpaceId)).runSize).toBe("s");
    expect((await spaceRow(ventes.id)).runSize).toBe("m");
    expect(await auditsOf("agent.run_size_updated")).toHaveLength(0);

    const own = await reset(
      AGENT,
      { setting: "run_size", space_ids: [ctx.defaultSpaceId] },
      orgOnlyHeaders(member),
    );
    expect(own.status).toBe(200);
  });

  it("answers 404 for a space the caller does not see, as for one that does not exist", async () => {
    const hidden = await seedSpace({ orgId: ctx.orgId, name: "Hidden", visibility: "private" });
    await seedSpacePackage(hidden.id, AGENT, { runSize: "l" });
    const member = await memberContext(ctx, "member", "admin");
    for (const spaceId of [hidden.id, "spc_nothing"]) {
      const res = await reset(
        AGENT,
        { setting: "run_size", space_ids: [ctx.defaultSpaceId, spaceId] },
        orgOnlyHeaders(member),
      );
      expect(res.status).toBe(404);
    }
    expect((await spaceRow(hidden.id)).runSize).toBe("l");
    expect((await spaceRow(ctx.defaultSpaceId)).runSize).toBe("s");
  });

  it("holds a space to the input-settings door's lock rule when the organization holds no value, rolling every space back", async () => {
    const strict = "@acme/strict";
    await seedAgent({
      id: strict,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: strict,
        version: "0.1.0",
        type: "agent",
        input: { schema: { ...INPUT_SCHEMA, required: ["topic"] } },
      },
    });
    await seedSpacePackage(ventes.id, strict, { inputSettings: inputs({ topic: "sales" }) });
    await seedSpacePackage(achats.id, strict, {
      inputSettings: inputs({ topic: "buying" }, ["topic"]),
    });
    const res = await reset(strict, {
      setting: "value",
      field: "topic",
      space_ids: [ventes.id, achats.id],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("locked_required_field_empty");
    expect((await spaceRow(ventes.id, strict)).inputSettings).toEqual(inputs({ topic: "sales" }));
  });

  it("resets a locked required field the organization's value fills", async () => {
    const strict = "@acme/strict";
    await seedAgent({
      id: strict,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: strict,
        version: "0.1.0",
        type: "agent",
        input: { schema: { ...INPUT_SCHEMA, required: ["topic"] } },
      },
    });
    await seedSpacePackage(achats.id, strict, {
      inputSettings: inputs({ topic: "buying" }, ["topic"]),
    });
    expect((await patch(strict, { values: { topic: "org" } })).status).toBe(200);
    const res = await reset(strict, { setting: "value", field: "topic", space_ids: [achats.id] });
    expect(res.status).toBe(200);
    expect((await spaceRow(achats.id, strict)).inputSettings).toEqual(inputs({}, ["topic"]));
  });

  it("refuses a setting of the other type, a misplaced or missing field and a malformed list", async () => {
    const wrong = await reset(AGENT, {
      setting: "block_user_connections",
      space_ids: [ventes.id],
    });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).toContain("block_user_connections");
    expect((await reset(INTEGRATION, { setting: "model", space_ids: [ventes.id] })).status).toBe(
      400,
    );
    for (const body of [
      { setting: "value", space_ids: [ventes.id] },
      { setting: "model", field: "topic", space_ids: [ventes.id] },
      { setting: "model", space_ids: [] },
      { setting: "model", space_ids: [ventes.id, ventes.id] },
      { setting: "model", space_ids: [ventes.id], extra: true },
    ]) {
      expect((await reset(AGENT, body)).status).toBe(400);
    }
    expect((await spaceRow(ventes.id)).modelId).toBe(modelA);
    expect((await spaceRow(ventes.id, INTEGRATION)).blockUserConnections).toBe(true);
  });

  it("refuses an API key, whatever its scopes", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: [...getApiKeyAllowedScopes()],
    });
    const res = await reset(
      AGENT,
      { setting: "run_size", space_ids: [ctx.defaultSpaceId] },
      { Authorization: `Bearer ${key.rawKey}` },
    );
    expect(res.status).toBe(403);
    expect((await spaceRow(ctx.defaultSpaceId)).runSize).toBe("s");
  });
});

describe("the organization's values keep every space's locks satisfiable", () => {
  const STRICT = "@acme/strict";

  beforeEach(async () => {
    await seedAgent({
      id: STRICT,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: STRICT,
        version: "0.1.0",
        type: "agent",
        input: {
          schema: {
            type: "object",
            properties: {
              topic: { type: "string" },
              tone: { type: "string", default: "warm" },
              note: { type: "string" },
            },
            required: ["topic", "tone"],
          },
        },
      },
    });
    expect((await patch(STRICT, { values: { topic: "org", note: "n" } })).status).toBe(200);
  });

  const lockIn = (spaceId: string, values: Record<string, unknown>, locked: string[]) =>
    seedSpacePackage(spaceId, STRICT, { inputSettings: inputs(values, locked) });

  async function expectRefused(res: Response, spaces: { id: string; name: string }[]) {
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; param: string; detail: string };
    expect(body).toMatchObject({ code: "locked_required_field_empty", param: "values.topic" });
    for (const space of spaces) {
      expect(body.detail).not.toContain(space.id);
      expect(body.detail).not.toContain(space.name);
    }
    expect((await orgRow(STRICT))?.inputValues).toEqual({ topic: "org", note: "n" });
  }

  it("refuses removing a value a space relies on, writing nothing, and only when `values` is sent", async () => {
    await lockIn(ctx.defaultSpaceId, {}, ["topic"]);
    await expectRefused(await patch(STRICT, { values: { note: "m" } }), []);
    expect((await patch(STRICT, { run_size: "s" })).status).toBe(200);
  });

  it("refuses it for a space the caller does not see, naming no space", async () => {
    const other = await memberContext(ctx, "member");
    const personal = await ensurePersonalSpaceFor(ctx.orgId, other.user.id);
    await lockIn(personal.id, {}, ["topic"]);
    await expectRefused(await patch(STRICT, { values: {} }), [personal]);
  });

  it("accepts it when the space fills the field itself, or the field is optional or defaulted", async () => {
    await lockIn(ctx.defaultSpaceId, { topic: "space" }, ["topic", "tone", "note"]);
    expect((await patch(STRICT, { values: {} })).status).toBe(200);
    expect(await orgRow(STRICT)).toBeUndefined();
  });

  it("accepts it once the space unlocks the field", async () => {
    await lockIn(ctx.defaultSpaceId, {}, ["topic"]);
    expect((await patch(STRICT, { values: {} })).status).toBe(400);
    const unlock = await app.request(`/api/agents/${STRICT}/input-settings`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ values: {}, locked_fields: [] }),
    });
    expect(unlock.status).toBe(200);
    expect((await patch(STRICT, { values: {} })).status).toBe(200);
  });
});
