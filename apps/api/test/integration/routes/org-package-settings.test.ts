// SPDX-License-Identifier: Apache-2.0

/**
 * `GET` / `PATCH /api/org-packages/{scope}/{name}/settings`: the organization's own settings of
 * a package, default values written once for every space. One authorization for both verbs (the
 * package must be the organization's, then the permission of its type), merge semantics and the
 * validation the space's doors run. How the settings combine with a space's is
 * `services/package-settings.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { auditEvents } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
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
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedOrgPackageSettings,
  seedPackage,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { updateSpacePackage } from "../../../src/services/space-packages.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const AGENT_ID = "@orgsettings/agent";
const INTEGRATION_ID = "@orgsettings/gmail";
const SKILL_ID = "@orgsettings/skill";
const FOREIGN_AGENT_ID = "@elsewhere/agent";

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    folder: { type: "string" },
    subject: { type: "string" },
    limit: { type: "number" },
  },
  required: ["subject"],
} as const;

describe("organization package settings doors", () => {
  let owner: TestContext;
  let admin: TestContext;
  let member: TestContext;
  let guest: TestContext;
  let foreign: TestContext;

  async function agentIn(ctx: TestContext, id: string) {
    await seedAgent({
      id,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: id,
        version: "0.1.0",
        type: "agent",
        description: "Agent",
        input: { schema: INPUT_SCHEMA },
      },
      draftContent: "Write.",
    });
  }

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "orgsettings" });
    admin = await memberContext(owner, "admin");
    member = await memberContext(owner, "member", "admin");
    guest = await memberContext(owner, "guest");
    foreign = await createTestContext({ orgSlug: "elsewhere" });
    await agentIn(owner, AGENT_ID);
    await agentIn(foreign, FOREIGN_AGENT_ID);
    await seedPackage({
      id: SKILL_ID,
      orgId: owner.orgId,
      type: "skill",
      homeSpaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      draftManifest: { name: SKILL_ID, version: "0.1.0", type: "skill" },
    });
    await seedPackage({
      id: INTEGRATION_ID,
      orgId: owner.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: owner.defaultSpaceId,
      draftManifest: localIntegrationManifest({
        name: INTEGRATION_ID,
        version: "0.1.0",
        displayName: "Gmail",
        description: "Gmail integration",
        auths: {
          api: {
            type: "api_key",
            authorizedUris: ["https://gmail.googleapis.com/**"],
            delivery: httpHeaderDelivery({
              name: "Authorization",
              prefix: "Bearer ",
              field: "api_key",
            }),
          },
        },
      }),
    });
  });

  const urlOf = (id: string) => `/api/org-packages/${id}/settings`;

  /** Org-level door: no `X-Space-Id`. */
  const read = (who: TestContext, id: string) =>
    app.request(urlOf(id), { headers: orgOnlyHeaders(who) });
  const write = (who: TestContext, id: string, body: unknown) =>
    app.request(urlOf(id), {
      method: "PATCH",
      headers: { ...orgOnlyHeaders(who), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  describe("authorization", () => {
    it("answers an administrator without an X-Space-Id", async () => {
      for (const who of [owner, admin]) {
        const res = await read(who, AGENT_ID);
        expect(res.status).toBe(200);
        expect(await json(res)).toMatchObject({
          object: "org_package_settings",
          packageId: AGENT_ID,
          type: "agent",
          modelId: null,
          generation_config: null,
          proxyId: null,
          values: {},
          block_user_connections: false,
        });
      }
      expect((await read(admin, INTEGRATION_ID)).status).toBe(200);
    });

    it("refuses a member and a guest on both verbs, whatever the package", async () => {
      for (const who of [member, guest]) {
        for (const id of [AGENT_ID, INTEGRATION_ID, FOREIGN_AGENT_ID, "@orgsettings/missing"]) {
          expect((await read(who, id)).status).toBe(403);
          expect((await write(who, id, { proxyId: "none" })).status).toBe(403);
        }
      }
    });

    it("answers a foreign organization's package like a missing one", async () => {
      const foreignRes = await read(owner, FOREIGN_AGENT_ID);
      const missingRes = await read(owner, "@elsewhere/missing");
      expect(foreignRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect((await json(foreignRes)).code).toBe((await json(missingRes)).code);
      // The body is not read first: a refusal never depends on its validity.
      expect((await write(owner, FOREIGN_AGENT_ID, { unknown_field: 1 })).status).toBe(404);
      expect(await json(await read(foreign, FOREIGN_AGENT_ID))).toMatchObject({
        packageId: FOREIGN_AGENT_ID,
      });
    });

    it("has no settings for a skill", async () => {
      expect((await read(owner, SKILL_ID)).status).toBe(404);
      expect((await write(owner, SKILL_ID, {})).status).toBe(404);
    });

    it("refuses an API key, which never holds org-agents:configure", async () => {
      const key = await seedApiKey({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        createdBy: owner.user.id,
        scopes: ["agents:read", "agents:configure"],
      });
      const headers = { Authorization: `Bearer ${key.rawKey}` };
      expect((await app.request(urlOf(AGENT_ID), { headers })).status).toBe(403);
      expect(
        (
          await app.request(urlOf(AGENT_ID), {
            method: "PATCH",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ proxyId: "none" }),
          })
        ).status,
      ).toBe(403);
    });
  });

  describe("fields by type", () => {
    it("refuses an integration field on an agent and an agent field on an integration", async () => {
      const onAgent = await write(owner, AGENT_ID, { block_user_connections: true });
      expect(onAgent.status).toBe(400);
      expect(await json(onAgent)).toMatchObject({ param: "block_user_connections" });

      for (const [field, value] of [
        ["modelId", null],
        ["generation_config", null],
        ["proxyId", "none"],
        ["values", {}],
      ] as const) {
        const res = await write(owner, INTEGRATION_ID, { [field]: value });
        expect(res.status, field).toBe(400);
        expect(await json(res)).toMatchObject({ param: field });
      }
    });

    it("sets the lock on members' connections for an integration", async () => {
      const res = await write(owner, INTEGRATION_ID, { block_user_connections: true });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ type: "integration", block_user_connections: true });
      expect(await json(await read(owner, INTEGRATION_ID))).toMatchObject({
        block_user_connections: true,
      });
    });

    it("is closed to fields it does not know", async () => {
      expect((await write(owner, AGENT_ID, { input_settings: {} })).status).toBe(400);
    });

    it("takes no locks: locked_fields is a field it does not know", async () => {
      const res = await write(owner, AGENT_ID, { locked_fields: ["folder"] });
      expect(res.status).toBe(400);
      expect(await json(await read(owner, AGENT_ID))).not.toHaveProperty("locked_fields");
    });
  });

  describe("merge semantics", () => {
    it("leaves an absent field as stored and clears a null one", async () => {
      await write(owner, AGENT_ID, { proxyId: "none", values: { folder: "inbox" } });

      const valuesOnly = await write(owner, AGENT_ID, { values: { folder: "sent" } });
      expect(await json(valuesOnly)).toMatchObject({ proxyId: "none", values: { folder: "sent" } });

      const cleared = await write(owner, AGENT_ID, { proxyId: null });
      expect(await json(cleared)).toMatchObject({ proxyId: null, values: { folder: "sent" } });
    });

    it("replaces values as a whole member", async () => {
      await write(owner, AGENT_ID, { values: { folder: "inbox", subject: "hi" } });
      const res = await write(owner, AGENT_ID, { values: { subject: "hello" } });
      expect((await json(res)).values).toEqual({ subject: "hello" });
    });
  });

  describe("model and generation settings", () => {
    async function codexModel() {
      const credential = await seedOrgModelProviderOAuth({
        orgId: owner.orgId,
        providerId: "codex",
      });
      return seedOrgModel({
        orgId: owner.orgId,
        configId: credential.configId!,
        modelId: "gpt-5.6-luna",
      });
    }

    it("refuses an unknown model and generation settings the model does not support", async () => {
      expect((await write(owner, AGENT_ID, { modelId: "raw-upstream-name" })).status).toBe(404);

      const model = await codexModel();
      const res = await write(owner, AGENT_ID, {
        modelId: model.id,
        generation_config: { temperature: 0.4 },
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ param: "generation_config" });
      expect(await json(await read(owner, AGENT_ID))).toMatchObject({ modelId: null });
    });

    it("names generation_config when no model resolves at all", async () => {
      const res = await write(owner, AGENT_ID, {
        modelId: null,
        generation_config: { temperature: 0.4 },
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ param: "generation_config" });
    });

    it("reconciles the stored generation settings when the model changes", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, {
        generationConfig: { temperature: 0.7 },
      });
      const model = await codexModel();

      const res = await write(owner, AGENT_ID, { modelId: model.id });

      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ modelId: model.id, generation_config: {} });
    });

    it("leaves the stored generation settings alone when the model is not named", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, {
        generationConfig: { temperature: 0.7 },
      });
      const res = await write(owner, AGENT_ID, { proxyId: "none" });
      expect(await json(res)).toMatchObject({ generation_config: { temperature: 0.7 } });
    });
  });

  describe("input settings", () => {
    it("refuses a wrong-typed value and prunes a key the schema does not declare", async () => {
      const bad = await write(owner, AGENT_ID, { values: { limit: "ten" } });
      expect(bad.status).toBe(400);

      const res = await write(owner, AGENT_ID, { values: { folder: "inbox", stray: 1 } });
      expect((await json(res)).values).toEqual({ folder: "inbox" });
    });
  });

  describe("audit", () => {
    const events = () =>
      db
        .select({ before: auditEvents.before, after: auditEvents.after })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.action, "package.org_settings.updated"),
            eq(auditEvents.resourceId, AGENT_ID),
          ),
        )
        .orderBy(auditEvents.id);

    it("records one event per change and none for a write that changed nothing", async () => {
      expect((await write(owner, AGENT_ID, { proxyId: "none" })).status).toBe(200);
      expect((await write(owner, AGENT_ID, { proxyId: "none" })).status).toBe(200);
      expect((await write(owner, AGENT_ID, {})).status).toBe(200);
      expect((await write(owner, AGENT_ID, { proxyId: null })).status).toBe(200);

      expect(await events()).toEqual([
        { before: { proxyId: null }, after: { proxyId: "none" } },
        { before: { proxyId: "none" }, after: { proxyId: null } },
      ]);
    });
  });

  describe("what a space's screens learn", () => {
    const space = (ctx: TestContext) => authHeaders(ctx);

    beforeEach(async () => {
      await seedSpacePackage(owner.defaultSpaceId, AGENT_ID);
    });

    it("model and proxy carry the organization's value beside the space's own", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, { proxyId: "none" });
      await updateSpacePackage({ orgId: owner.orgId, spaceId: owner.defaultSpaceId }, AGENT_ID, {
        generationConfig: { temperature: 0.7 },
      });

      const model = await app.request(`/api/agents/${AGENT_ID}/model`, { headers: space(owner) });
      expect(await json(model)).toEqual({
        modelId: null,
        generation: { temperature: 0.7 },
        organization: { modelId: null, generation: null },
      });

      const proxy = await app.request(`/api/agents/${AGENT_ID}/proxy`, { headers: space(owner) });
      expect(await json(proxy)).toEqual({
        proxyId: null,
        resolved: false,
        organization: { proxyId: "none" },
      });
    });

    it("agent detail serves the effective input with the space's own and the organization's values", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, {
        inputSettings: { values: { folder: "org", limit: 3 }, locked: [] },
      });
      await updateSpacePackage({ orgId: owner.orgId, spaceId: owner.defaultSpaceId }, AGENT_ID, {
        inputSettings: { values: { limit: 9 }, locked: ["limit"] },
      });

      const res = await app.request(`/api/packages/agents/${AGENT_ID}`, { headers: space(owner) });
      const { input } = (await json(res)) as {
        input: Record<string, unknown>;
      };

      expect(input).toMatchObject({
        values: { folder: "org", limit: 9 },
        locked_fields: ["limit"],
        own: { values: { limit: 9 }, locked_fields: ["limit"] },
      });
      expect(input.organization).toEqual({ values: { folder: "org", limit: 3 } });
    });

    it("a space that gives no value for a field inherits the organization's", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, {
        inputSettings: { values: { folder: "org" }, locked: [] },
      });
      const res = await app.request(`/api/agents/${AGENT_ID}/input-settings`, {
        method: "PUT",
        headers: { ...space(owner), "Content-Type": "application/json" },
        body: JSON.stringify({ values: { limit: 2 }, locked_fields: [] }),
      });
      expect(res.status).toBe(200);
      const detail = (await json(
        await app.request(`/api/packages/agents/${AGENT_ID}`, { headers: space(owner) }),
      )) as { input: { values: Record<string, unknown> } };
      expect(detail.input.values).toEqual({ folder: "org", limit: 2 });
    });

    it("the space's lock check counts the organization's value", async () => {
      await seedOrgPackageSettings(owner.orgId, AGENT_ID, {
        inputSettings: { values: { subject: "from the organization" }, locked: [] },
      });
      const res = await app.request(`/api/agents/${AGENT_ID}/input-settings`, {
        method: "PUT",
        headers: { ...space(owner), "Content-Type": "application/json" },
        body: JSON.stringify({ values: {}, locked_fields: ["subject"] }),
      });
      expect(res.status).toBe(200);
    });

    it("integration detail says the organization imposes the lock", async () => {
      await seedSpacePackage(owner.defaultSpaceId, INTEGRATION_ID);
      const detail = async () =>
        json(await app.request(`/api/integrations/${INTEGRATION_ID}`, { headers: space(owner) }));
      expect(await detail()).toMatchObject({
        block_user_connections: false,
        organization_blocks_user_connections: false,
      });

      await write(owner, INTEGRATION_ID, { block_user_connections: true });

      expect(await detail()).toMatchObject({
        block_user_connections: true,
        organization_blocks_user_connections: true,
      });
      const list = (await json(
        await app.request("/api/integrations", { headers: space(owner) }),
      )) as { data: Array<{ id: string; organization_blocks_user_connections?: boolean }> };
      expect(list.data.find((row) => row.id === INTEGRATION_ID)).toMatchObject({
        organization_blocks_user_connections: true,
      });
    });

    describe("a space that sets only generation settings is judged against the organization's model", () => {
      const body = { temperature: 0.4 };
      const viaSpace = () =>
        app.request(`/api/spaces/${owner.defaultSpaceId}/packages/${AGENT_ID}`, {
          method: "PATCH",
          headers: { ...space(owner), "Content-Type": "application/json" },
          body: JSON.stringify({ generation_config: body }),
        });
      const viaAgent = () =>
        app.request(`/api/agents/${AGENT_ID}/model`, {
          method: "PATCH",
          headers: { ...space(owner), "Content-Type": "application/json" },
          body: JSON.stringify({ modelId: null, generation: body }),
        });

      /** The organization-wide default takes a temperature; the model the organization pins does not. */
      beforeEach(async () => {
        const key = await seedOrgModelProviderKey({ orgId: owner.orgId, providerId: "openai" });
        const fallback = await seedOrgModel({
          orgId: owner.orgId,
          configId: key.configId!,
          modelId: "gpt-4o",
        });
        await defaultModel.setDefault(owner.orgId, fallback.id);
        const oauth = await seedOrgModelProviderOAuth({ orgId: owner.orgId, providerId: "codex" });
        const pinned = await seedOrgModel({
          orgId: owner.orgId,
          configId: oauth.configId!,
          modelId: "gpt-5.6-luna",
        });
        // Control: before the organization pins a model, the default accepts these settings.
        expect((await viaSpace()).status).toBe(200);
        expect((await viaAgent()).status).toBe(200);
        await seedOrgPackageSettings(owner.orgId, AGENT_ID, { modelId: pinned.id });
      });

      it("PATCH /api/spaces/{id}/packages/{scope}/{name}", async () => {
        const res = await viaSpace();
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ param: "generation_config" });
      });

      it("PATCH /api/agents/{scope}/{name}/model", async () => {
        const res = await viaAgent();
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ param: "generation" });
      });
    });
  });
});
