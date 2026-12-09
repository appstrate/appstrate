// SPDX-License-Identifier: Apache-2.0

/**
 * `/api/model-configs` (#2451): a model configuration names a provider family (or a
 * gateway's endpoint) and holds its connections and its models. An organization may hold
 * several of one family or endpoint, a derived label numbered to tell them apart; `models:read`
 * lists, `models:write` creates and edits, `models:delete` deletes it with its connections
 * and models, clearing the default that named one. Its side (`provided_by`) changes only
 * once the side it leaves holds no connection, and a configuration backing an alias or the
 * default never turns to its members.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  auditEvents,
  modelConfigs,
  modelProviderCredentials,
  orgModels,
  orgPackageSettings,
  organizations,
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
  seedApiKey,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedOrgOffer,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { registerModelProvider } from "../../../src/services/model-providers/registry.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { TEST_FAMILYLESS_PROVIDER } from "../../helpers/test-oauth-provider.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";

const app = getTestApp();
const CONFIGS = "/api/model-configs";

interface ConfigInfo {
  id: string;
  providerId: string;
  label: string;
  base_url: string | null;
  provided_by: "organization" | "members";
  accepts: { providerId: string; authMode: string }[];
  org_connection: "active" | "needs_reconnection" | "none";
  own_connection: "active" | "needs_reconnection" | "none";
  personal_connection_count: number | null;
  pinned_agent_count: number | null;
  pinned_schedule_count: number | null;
  model_count: number;
}

/** A refusal the service words on one parameter (`invalid_request` + `param`). */
async function expectInvalidParam(res: Response, param: string): Promise<void> {
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "invalid_request", param });
}

let owner: TestContext;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "configs" });
});

function send(method: string, path: string, body?: unknown, as: TestContext = owner) {
  return app.request(path, {
    method,
    headers: authHeaders(as, body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function create(body: Record<string, unknown>, as: TestContext = owner): Promise<ConfigInfo> {
  const res = await send("POST", CONFIGS, body, as);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as ConfigInfo;
}

async function list(as: TestContext = owner): Promise<ConfigInfo[]> {
  const res = await send("GET", CONFIGS, undefined, as);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: ConfigInfo[] }).data;
}

const gateway = (base_url: string, extra: Record<string, unknown> = {}) =>
  create({ providerId: "openai-compatible", base_url, ...extra });

/** An API key of the owner carrying exactly `scopes`, as request headers. */
async function keyWith(scopes: string[]): Promise<Record<string, string>> {
  const key = await seedApiKey({
    orgId: owner.orgId,
    spaceId: owner.defaultSpaceId,
    createdBy: owner.user.id,
    scopes,
  });
  return { Authorization: `Bearer ${key.rawKey}` };
}

describe("POST /api/model-configs", () => {
  it("creates a family configuration, filed under the family's provider", async () => {
    const config = await create({ providerId: "openai" });
    expect(config).toMatchObject({
      providerId: "openai",
      base_url: null,
      provided_by: "organization",
      org_connection: "none",
      own_connection: "none",
      personal_connection_count: 0,
      model_count: 0,
    });
    // Its accepted connection providers include the family's subscription wrapper.
    expect(config.accepts.map((a) => a.providerId)).toEqual(
      expect.arrayContaining(["openai", "test-oauth"]),
    );
  });

  it("creates a gateway configuration with its endpoint, provided by its members", async () => {
    const config = await gateway("https://gateway.example.test/v1", {
      label: "Our gateway",
      provided_by: "members",
    });
    expect(config).toMatchObject({
      providerId: "openai-compatible",
      base_url: "https://gateway.example.test/v1",
      label: "Our gateway",
      provided_by: "members",
    });
  });

  it("holds several configurations of a family or endpoint, numbering the derived label", async () => {
    const first = await create({ providerId: "anthropic" });
    const second = await create({ providerId: "anthropic", provided_by: "members" });
    expect([first.label, second.label]).toEqual(["Anthropic", "Anthropic 2"]);
    expect(second.provided_by).toBe("members");

    await gateway("https://a.example.test/v1");
    await gateway("https://a.example.test/v1/");
    expect(await list()).toHaveLength(4);
  });

  it("refuses a gateway without base_url, a family with one, an unknown provider and a non-http endpoint", async () => {
    await expectInvalidParam(
      await send("POST", CONFIGS, { providerId: "openai-compatible" }),
      "base_url",
    );
    await expectInvalidParam(
      await send("POST", CONFIGS, {
        providerId: "openai",
        base_url: "https://elsewhere.example.test/v1",
      }),
      "base_url",
    );
    await expectInvalidParam(
      await send("POST", CONFIGS, { providerId: "@nope/provider" }),
      "providerId",
    );
    await expectRejectedField(
      await send("POST", CONFIGS, {
        providerId: "openai-compatible",
        base_url: "ftp://gateway.example.test",
      }),
      "base_url",
    );
    expect(await list()).toEqual([]);
  });

  it("refuses an unknown field", async () => {
    await expectRejectedField(
      await send("POST", CONFIGS, { providerId: "openai", provider_id: "openai" }),
      "provider_id",
    );
  });
});

describe("GET /api/model-configs", () => {
  it("states the organization connection, the personal count and the model count", async () => {
    const config = await create({ providerId: "openai" });
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      apiKey: "sk-org",
      configId: config.id,
    });
    const member = await memberContext(owner, "member");
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      apiKey: "sk-member",
      ownerUserId: member.user.id,
      createdBy: member.user.id,
      configId: config.id,
    });
    await seedOrgModel({
      orgId: owner.orgId,
      configId: config.id,
      label: "GPT",
      modelId: "gpt-5.5",
    });

    const [listed] = await list();
    expect(listed).toMatchObject({
      id: config.id,
      org_connection: "active",
      personal_connection_count: 1,
      model_count: 1,
    });

    // An admin reads the count like the owner; a member, who reads no organization
    // connections, is told none.
    const admin = await memberContext(owner, "admin");
    expect((await list(admin))[0]!.personal_connection_count).toBe(1);
    const [forMember] = await list(member);
    expect(forMember).toMatchObject({ id: config.id, personal_connection_count: null });
  });

  it("counts the agents pinned on its models and the enabled schedules they serve", async () => {
    const [a, b] = [
      await create({ providerId: "openai" }),
      await create({ providerId: "anthropic" }),
    ];
    const modelA = await seedOrgModel({ orgId: owner.orgId, configId: a.id, modelId: "gpt-5.5" });
    const modelB = await seedOrgModel({ orgId: owner.orgId, configId: b.id });
    const team = await seedSpace({ orgId: owner.orgId, name: "Team" });
    const pinned = await seedPackage({ orgId: owner.orgId, id: "@configs/pinned" });
    const elsewhere = await seedPackage({ orgId: owner.orgId, id: "@configs/elsewhere" });
    const unpinned = await seedPackage({ orgId: owner.orgId, id: "@configs/unpinned" });
    const off = await seedPackage({ orgId: owner.orgId, id: "@configs/off" });
    // One agent pinned on A in two spaces counts once; one pinned on B is not A's.
    await seedSpacePackage(owner.defaultSpaceId, pinned.id, { modelId: modelA.id });
    await seedSpacePackage(team.id, pinned.id, { modelId: modelA.id });
    await seedSpacePackage(owner.defaultSpaceId, elsewhere.id, { modelId: modelB.id });
    await seedSpacePackage(owner.defaultSpaceId, unpinned.id);
    // A switched-off placement serves nothing already: neither it nor its schedules count.
    await seedSpacePackage(owner.defaultSpaceId, off.id, { modelId: modelA.id, enabled: false });
    const schedule = (packageId: string, extra: Record<string, unknown> = {}) =>
      seedSchedule({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        packageId,
        userId: owner.user.id,
        ...extra,
      });
    await schedule(pinned.id); // inherits A: counted
    await schedule(pinned.id, { modelIdOverride: modelB.id }); // overridden to B
    await schedule(pinned.id, { enabled: false }); // disabled
    await schedule(unpinned.id, { modelIdOverride: modelA.id }); // overridden onto A: counted
    await schedule(off.id); // placement switched off

    const byId = new Map((await list()).map((c) => [c.id, c]));
    expect(byId.get(a.id)).toMatchObject({ pinned_agent_count: 1, pinned_schedule_count: 2 });
    expect(byId.get(b.id)).toMatchObject({ pinned_agent_count: 1, pinned_schedule_count: 1 });

    const member = await memberContext(owner, "member");
    expect((await list(member)).find((c) => c.id === a.id)).toMatchObject({
      pinned_agent_count: null,
      pinned_schedule_count: null,
    });
  });

  it("counts a schedule only where its agent is active, and never another organization's", async () => {
    const a = await create({ providerId: "openai" });
    const modelA = await seedOrgModel({ orgId: owner.orgId, configId: a.id, modelId: "gpt-5.5" });
    const schedule = (orgId: string, spaceId: string, packageId: string, userId: string) =>
      seedSchedule({ orgId, spaceId, packageId, userId, modelIdOverride: modelA.id });
    // No placement row: the activation rule decides, not "has a row".
    const offeredToAdmins = await seedPackage({ orgId: owner.orgId, id: "@configs/admins" });
    const offeredEverywhere = await seedPackage({ orgId: owner.orgId, id: "@configs/everywhere" });
    const system = await seedPackage({
      id: "@appstrate/system-agent",
      orgId: null,
      source: "system",
    });
    // Offered to the personal spaces only: it reaches none of the team spaces.
    await seedOrgOffer(owner.orgId, offeredToAdmins.id, {
      allPersonalSpaces: true,
      allTeamSpaces: false,
    });
    await seedOrgOffer(owner.orgId, offeredEverywhere.id);
    const unplaced = await seedPackage({ orgId: owner.orgId, id: "@configs/unplaced" });
    for (const pkg of [offeredToAdmins, offeredEverywhere, system, unplaced])
      await schedule(owner.orgId, owner.defaultSpaceId, pkg.id, owner.user.id);

    // Another organization pointing at A's model id, by override and by pin: not A's.
    const other = await createTestContext({ orgSlug: "configs-pins-other" });
    const foreign = await seedPackage({ orgId: other.orgId, id: "@configs-pins-other/agent" });
    await seedSpacePackage(other.defaultSpaceId, foreign.id, { modelId: modelA.id });
    await schedule(other.orgId, other.defaultSpaceId, foreign.id, other.user.id);

    // Counted: the offer reaching every space and the system agent.
    expect((await list()).find((c) => c.id === a.id)).toMatchObject({
      pinned_agent_count: 0,
      pinned_schedule_count: 2,
    });
  });

  it("counts the schedules falling back to the organization default on its configuration", async () => {
    const [a, b] = [
      await create({ providerId: "openai" }),
      await create({ providerId: "anthropic" }),
    ];
    const modelA = await seedOrgModel({ orgId: owner.orgId, configId: a.id, modelId: "gpt-5.5" });
    const modelB = await seedOrgModel({ orgId: owner.orgId, configId: b.id });
    await db
      .update(organizations)
      .set({ defaultModelId: modelA.id })
      .where(eq(organizations.id, owner.orgId));
    const unpinned = await seedPackage({ orgId: owner.orgId, id: "@configs/unpinned" });
    const pinnedB = await seedPackage({ orgId: owner.orgId, id: "@configs/pinned-b" });
    await seedSpacePackage(owner.defaultSpaceId, unpinned.id);
    await seedSpacePackage(owner.defaultSpaceId, pinnedB.id, { modelId: modelB.id });
    const schedule = (packageId: string, extra: Record<string, unknown> = {}) =>
      seedSchedule({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        packageId,
        userId: owner.user.id,
        ...extra,
      });
    await schedule(unpinned.id); // falls back to the default: A's
    await schedule(unpinned.id, { modelIdOverride: modelB.id }); // its own: B's
    await schedule(pinnedB.id); // the agent's pin: B's

    const byId = new Map((await list()).map((c) => [c.id, c]));
    // An agent left on the default is not pinned: only its schedule counts.
    expect(byId.get(a.id)).toMatchObject({ pinned_agent_count: 0, pinned_schedule_count: 1 });
    expect(byId.get(b.id)).toMatchObject({ pinned_agent_count: 1, pinned_schedule_count: 2 });
  });

  it("counts an agent pinned at the organization's level, and the schedules inheriting it", async () => {
    const [a, b] = [
      await create({ providerId: "openai" }),
      await create({ providerId: "anthropic" }),
    ];
    const modelA = await seedOrgModel({ orgId: owner.orgId, configId: a.id, modelId: "gpt-5.5" });
    const modelB = await seedOrgModel({ orgId: owner.orgId, configId: b.id });
    const team = await seedSpace({ orgId: owner.orgId, name: "Team" });
    const agent = await seedPackage({ orgId: owner.orgId, id: "@configs/org-pinned" });
    await db
      .insert(orgPackageSettings)
      .values({ orgId: owner.orgId, packageId: agent.id, modelId: modelA.id });
    // The org's pin and a space inheriting it count the agent once on A; a space pinning B
    // counts it on B too.
    await seedSpacePackage(owner.defaultSpaceId, agent.id);
    await seedSpacePackage(team.id, agent.id, { modelId: modelB.id });
    const schedule = (spaceId: string) =>
      seedSchedule({ orgId: owner.orgId, spaceId, packageId: agent.id, userId: owner.user.id });
    await schedule(owner.defaultSpaceId); // inherits the org's pin: A's
    await schedule(team.id); // the space's pin: B's

    const byId = new Map((await list()).map((c) => [c.id, c]));
    expect(byId.get(a.id)).toMatchObject({ pinned_agent_count: 1, pinned_schedule_count: 1 });
    expect(byId.get(b.id)).toMatchObject({ pinned_agent_count: 1, pinned_schedule_count: 1 });
  });

  it("lists only the caller's organization", async () => {
    await create({ providerId: "openai" });
    const other = await createTestContext({ orgSlug: "configs-other" });
    expect(await list(other)).toEqual([]);
  });
});

describe("PATCH /api/model-configs/:id", () => {
  it("renames, moves a gateway's endpoint and changes its side while it has no connection", async () => {
    const config = await gateway("https://a.example.test/v1");

    const res = await send("PATCH", `${CONFIGS}/${config.id}`, {
      label: "Renamed",
      base_url: "https://moved.example.test/v1",
      provided_by: "members",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({
      label: "Renamed",
      base_url: "https://moved.example.test/v1",
      provided_by: "members",
    });
  });

  it("refuses an endpoint on a family configuration, and an unknown configuration as absent", async () => {
    const config = await create({ providerId: "openai" });
    await expectInvalidParam(
      await send("PATCH", `${CONFIGS}/${config.id}`, { base_url: "https://x.example.test" }),
      "base_url",
    );

    const foreign = await createTestContext({ orgSlug: "configs-foreign" });
    const theirs = await create({ providerId: "openai" }, foreign);
    expect((await send("PATCH", `${CONFIGS}/${theirs.id}`, { label: "Mine" })).status).toBe(404);
    expect((await send("PATCH", `${CONFIGS}/not-a-uuid`, { label: "Mine" })).status).toBe(404);
  });
});

describe("DELETE /api/model-configs/:id", () => {
  it("deletes the configuration with its connections and models, and clears the default", async () => {
    const config = await create({ providerId: "openai" });
    const key = await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      apiKey: "sk-org",
      configId: config.id,
    });
    const model = await seedOrgModel({
      orgId: owner.orgId,
      configId: config.id,
      label: "GPT",
      modelId: "gpt-5.5",
    });
    const setDefault = await send("PUT", "/api/models/default", { modelId: model.id });
    expect(setDefault.status, await setDefault.clone().text()).toBe(200);

    const res = await send("DELETE", `${CONFIGS}/${config.id}`);
    expect(res.status).toBe(204);

    const events = await db
      .select({ action: auditEvents.action, resourceId: auditEvents.resourceId })
      .from(auditEvents)
      .where(eq(auditEvents.orgId, owner.orgId));
    expect(events).toContainEqual({
      action: "model_provider_credential.deleted",
      resourceId: key.id,
    });
    expect(events).toContainEqual({ action: "model.deleted", resourceId: model.id });
    expect(events).toContainEqual({ action: "model_config.deleted", resourceId: config.id });

    expect(await db.select().from(orgModels).where(eq(orgModels.id, model.id))).toHaveLength(0);
    expect(
      await db
        .select()
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.id, key.id)),
    ).toHaveLength(0);
    const [org] = await db
      .select({ defaultModelId: organizations.defaultModelId })
      .from(organizations)
      .where(eq(organizations.id, owner.orgId));
    expect(org!.defaultModelId).toBeNull();
    expect((await send("DELETE", `${CONFIGS}/${config.id}`)).status).toBe(404);
  });
});

describe("permissions", () => {
  it("lets a member read, and refuses them create, edit and delete", async () => {
    const config = await create({ providerId: "openai" });
    const member = await memberContext(owner, "member");

    expect((await send("GET", CONFIGS, undefined, member)).status).toBe(200);
    expect((await send("POST", CONFIGS, { providerId: "anthropic" }, member)).status).toBe(403);
    expect((await send("PATCH", `${CONFIGS}/${config.id}`, { label: "x" }, member)).status).toBe(
      403,
    );
    expect((await send("DELETE", `${CONFIGS}/${config.id}`, undefined, member)).status).toBe(403);
    expect(await list()).toHaveLength(1);
  });

  it("lets an admin create, edit and delete", async () => {
    const admin = await memberContext(owner, "admin");
    const config = await create({ providerId: "anthropic" }, admin);
    expect(
      (await send("PATCH", `${CONFIGS}/${config.id}`, { label: "Claude" }, admin)).status,
    ).toBe(200);
    expect((await send("DELETE", `${CONFIGS}/${config.id}`, undefined, admin)).status).toBe(204);
  });
});

describe("PATCH /api/model-configs/:id — the endpoint is frozen by connections", () => {
  it("freezes base_url while the configuration has connections, and accepts its own spelling", async () => {
    const config = await gateway("https://a.example.test/v1");
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai-compatible",
      configId: config.id,
    });

    const res = await send("PATCH", `${CONFIGS}/${config.id}`, {
      base_url: "https://b.example.test/v1",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "model_config_has_connections",
      connection_count: 1,
    });
    const [stored] = await db.select().from(modelConfigs).where(eq(modelConfigs.id, config.id));
    expect(stored!.baseUrl).toBe("https://a.example.test/v1");

    // The same endpoint, spelled differently, moves nothing: it is not refused.
    const same = await send("PATCH", `${CONFIGS}/${config.id}`, {
      base_url: "https://a.example.test/v1/",
    });
    expect(same.status, await same.clone().text()).toBe(200);
    // Other fields stay editable with connections.
    const renamed = await send("PATCH", `${CONFIGS}/${config.id}`, { label: "Renamed" });
    expect(renamed.status).toBe(200);
  });

  it("refuses a blank label and an empty patch with 400", async () => {
    const config = await create({ providerId: "openai" });
    await expectRejectedField(
      await send("PATCH", `${CONFIGS}/${config.id}`, { label: "   " }),
      "label",
    );
    const empty = await send("PATCH", `${CONFIGS}/${config.id}`, {});
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ code: "validation_failed" });
  });
});

describe("DELETE /api/model-configs/:id — API key scopes", () => {
  const configCount = async () =>
    (await db.select().from(modelConfigs).where(eq(modelConfigs.orgId, owner.orgId))).length;

  it("needs models:delete and model-provider-credentials:delete", async () => {
    const config = await create({ providerId: "openai" });
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      configId: config.id,
    });
    for (const scopes of [["models:delete"], ["model-provider-credentials:delete"]]) {
      const res = await app.request(`${CONFIGS}/${config.id}`, {
        method: "DELETE",
        headers: await keyWith(scopes),
      });
      expect(res.status).toBe(403);
      expect(await configCount()).toBe(1);
    }
    const both = await app.request(`${CONFIGS}/${config.id}`, {
      method: "DELETE",
      headers: await keyWith(["models:delete", "model-provider-credentials:delete"]),
    });
    expect(both.status, await both.clone().text()).toBe(204);
    expect(await configCount()).toBe(0);
  });
});

describe("POST /api/model-configs — the family's provider", () => {
  beforeAll(() => {
    seedTestModelProviders();
    registerModelProvider(TEST_FAMILYLESS_PROVIDER);
  });
  afterAll(() => seedTestModelProviders());

  it("files a wrapper's configuration under its family's provider", async () => {
    const wrapped = await create({ providerId: "test-oauth" });
    expect(wrapped.providerId).toBe("openai");
  });

  it("keeps a wrapper's own id when its family is no registered provider", async () => {
    const config = await create({ providerId: TEST_FAMILYLESS_PROVIDER.providerId });
    expect(config.providerId).toBe(TEST_FAMILYLESS_PROVIDER.providerId);
    expect(config.accepts.map((a) => a.providerId)).toEqual([TEST_FAMILYLESS_PROVIDER.providerId]);
  });
});

describe("GET /api/model-configs — connection facts", () => {
  it("reports an organization connection that needs reconnection, until an active one exists", async () => {
    const config = await create({ providerId: "openai" });
    await seedOrgModelProviderOAuth({
      orgId: owner.orgId,
      providerId: "test-oauth",
      configId: config.id,
      needsReconnection: true,
    });
    expect((await list())[0]).toMatchObject({
      id: config.id,
      org_connection: "needs_reconnection",
    });

    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      configId: config.id,
    });
    expect((await list())[0]).toMatchObject({ org_connection: "active" });
  });

  it("counts members with a personal connection, not their connections", async () => {
    const config = await create({ providerId: "openai" });
    const alice = await memberContext(owner, "member");
    const bob = await memberContext(owner, "member");
    // Alice holds two connections (a key and a subscription), Bob one.
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      configId: config.id,
      ownerUserId: alice.user.id,
      createdBy: alice.user.id,
    });
    await seedOrgModelProviderOAuth({
      orgId: owner.orgId,
      providerId: "test-oauth",
      configId: config.id,
      ownerUserId: alice.user.id,
      createdBy: alice.user.id,
    });
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      configId: config.id,
      ownerUserId: bob.user.id,
      createdBy: bob.user.id,
    });
    expect((await list())[0]).toMatchObject({ personal_connection_count: 2 });
  });

  it("withholds the personal count from a caller without model-provider-credentials:read, API key and chat loopback bearer alike", async () => {
    const config = await create({ providerId: "openai" });
    const member = await memberContext(owner, "member");
    await seedOrgModelProviderKey({
      orgId: owner.orgId,
      providerId: "openai",
      configId: config.id,
      ownerUserId: member.user.id,
      createdBy: member.user.id,
    });
    const doors = {
      "API key": keyWith,
      "loopback bearer": async (permissions: string[]) =>
        loopbackHeaders(owner, owner.orgId, { orgRole: "owner", permissions }),
    };
    for (const [door, headersFor] of Object.entries(doors)) {
      for (const [grants, expected] of [
        [["models:read"], null],
        [["models:read", "model-provider-credentials:read"], 1],
      ] as const) {
        const res = await app.request(CONFIGS, { headers: await headersFor([...grants]) });
        expect(res.status, `${door}: ${await res.clone().text()}`).toBe(200);
        const [listed] = ((await res.json()) as { data: ConfigInfo[] }).data;
        expect(listed!.personal_connection_count, `${door} ${grants.join()}`).toBe(expected);
      }
    }
  });

  for (const { providedBy, memberRead, ownerRead } of [
    {
      providedBy: "members",
      memberRead: { provided_by: "members", org_connection: "none", own_connection: "active" },
      ownerRead: { own_connection: "none", personal_connection_count: 1 },
    },
    {
      // A leftover only 0062 leaves: a personal connection of an organization configuration.
      providedBy: "organization",
      memberRead: { provided_by: "organization", own_connection: "none" },
      ownerRead: { personal_connection_count: 1 },
    },
  ] as const) {
    it(`states the caller's own connection on a configuration provided by ${providedBy === "members" ? "members" : "the organization, a leftover counted all the same"}`, async () => {
      const config = await create({ providerId: "openai", provided_by: providedBy });
      const member = await memberContext(owner, "member");
      await seedOrgModelProviderKey({
        orgId: owner.orgId,
        providerId: "openai",
        configId: config.id,
        ownerUserId: member.user.id,
        createdBy: member.user.id,
      });

      expect((await list(member))[0]).toMatchObject(memberRead);
      expect((await list(owner))[0]).toMatchObject(ownerRead);
    });
  }
});

describe("DELETE /api/model-configs/:id — scope of the removal", () => {
  async function configWithModel(providerId: string, modelId: string) {
    const config = await create({ providerId: providerId });
    await seedOrgModelProviderKey({ orgId: owner.orgId, providerId, configId: config.id });
    const model = await seedOrgModel({
      orgId: owner.orgId,
      configId: config.id,
      label: modelId,
      modelId,
    });
    return { config, model };
  }

  it("keeps a default that names a model of another configuration", async () => {
    const doomed = await configWithModel("openai", "gpt-5.5");
    const kept = await configWithModel("anthropic", "claude-sonnet-4-5");
    expect((await send("PUT", "/api/models/default", { modelId: kept.model.id })).status).toBe(200);

    expect((await send("DELETE", `${CONFIGS}/${doomed.config.id}`)).status).toBe(204);

    const [org] = await db
      .select({ defaultModelId: organizations.defaultModelId })
      .from(organizations)
      .where(eq(organizations.id, owner.orgId));
    expect(org!.defaultModelId).toBe(kept.model.id);
  });

  it("answers 404 for another organization's configuration and removes nothing", async () => {
    const foreign = await createTestContext({ orgSlug: "configs-delete-foreign" });
    const theirs = await create({ providerId: "openai" }, foreign);
    await seedOrgModelProviderKey({
      orgId: foreign.orgId,
      providerId: "openai",
      configId: theirs.id,
    });

    expect((await send("DELETE", `${CONFIGS}/${theirs.id}`)).status).toBe(404);

    expect(await list(foreign)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.configId, theirs.id)),
    ).toHaveLength(1);
  });
});

describe("PATCH /api/model-configs/:id — the side", () => {
  const side = async (configId: string) =>
    (await db.select().from(modelConfigs).where(eq(modelConfigs.id, configId)))[0]!.providedBy;

  for (const { from, to } of [
    { from: "organization", to: "members" },
    { from: "members", to: "organization" },
  ] as const) {
    it(`refuses leaving the ${from} side while it holds connections, counting only those, then accepts once they are gone`, async () => {
      const config = await create({ providerId: "openai", provided_by: from });
      const member = await memberContext(owner, "member");
      const key = await seedOrgModelProviderKey({
        orgId: owner.orgId,
        providerId: "openai",
        configId: config.id,
        ...(from === "members" ? { ownerUserId: member.user.id, createdBy: member.user.id } : {}),
      });

      const refused = await send("PATCH", `${CONFIGS}/${config.id}`, { provided_by: to });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "model_config_has_connections",
        connection_count: 1,
      });
      expect(await side(config.id)).toBe(from);
      // Naming the side it already has is no change, whatever its connections.
      const same = await send("PATCH", `${CONFIGS}/${config.id}`, { provided_by: from });
      expect(same.status, await same.clone().text()).toBe(200);

      await db.delete(modelProviderCredentials).where(eq(modelProviderCredentials.id, key.id));
      const accepted = await send("PATCH", `${CONFIGS}/${config.id}`, { provided_by: to });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      expect(await accepted.json()).toMatchObject({ provided_by: to });
    });
  }

  it("refuses turning to the members a configuration whose models back an alias, not one holding the default", async () => {
    const config = await create({ providerId: "openai" });
    const alias = await seedOrgModel({
      orgId: owner.orgId,
      configId: config.id,
      label: "Team model",
      modelId: "gpt-5.5",
      aliased: true,
    });

    const aliased = await send("PATCH", `${CONFIGS}/${config.id}`, { provided_by: "members" });
    expect(aliased.status).toBe(409);
    expect(await aliased.json()).toMatchObject({
      code: "model_config_holds_aliases",
      alias_count: 1,
    });
    expect(await side(config.id)).toBe("organization");

    await db.update(orgModels).set({ aliased: false }).where(eq(orgModels.id, alias.id));
    await db
      .update(organizations)
      .set({ defaultModelId: alias.id })
      .where(eq(organizations.id, owner.orgId));
    const accepted = await send("PATCH", `${CONFIGS}/${config.id}`, { provided_by: "members" });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await side(config.id)).toBe("members");
  });
});
