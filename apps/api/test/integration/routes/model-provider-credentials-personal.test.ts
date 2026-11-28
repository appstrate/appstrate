// SPDX-License-Identifier: Apache-2.0

/**
 * Personal model credentials over HTTP: who may create, see, edit and delete a
 * credential owned by one member, what an admin sees, the side a configuration is provided by,
 * and the pairing doors that mint subscriptions.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { registerModelProvider } from "../../../src/services/model-providers/registry.ts";
import {
  createApiKeyCredential,
  createOAuthCredential,
} from "../../../src/services/model-providers/credentials.ts";
import { clearResolvedModelCache } from "../../../src/services/resolved-model-cache.ts";
import { seedModelConfigFor } from "../../helpers/seed.ts";
import { db } from "../../helpers/db.ts";
import { modelConfigs } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";

const app = getTestApp();

const CREDENTIALS = "/api/model-provider-credentials";
const PAIRINGS = "/api/model-providers-oauth/pairing";
/** Baseline test provider: overridable, so its connections join a configuration of an endpoint. */
const CUSTOM_ENDPOINT_PROVIDER = "test-apikey";
/** Fixed endpoint, so a personal key can be created on it. */
const FIXED_KEY_PROVIDER = "test-fixed-apikey";
/** Same fixed endpoint, its configuration provided by the organization: organization keys go here. */
const ORG_KEY_PROVIDER = "test-fixed-apikey-org";
/** A private endpoint: a probe is refused as BLOCKED_URL before any network call. */
const FIXED_KEY_BASE_URL = "http://10.255.255.9:9/v1";
const OAUTH_PROVIDER = "test-oauth";

interface CredentialRow {
  id: string;
  label: string;
  source: string;
  owner_type: "org" | "user";
  owner_id: string | null;
  owner_name: string | null;
}

/**
 * Make the configuration `providerId`'s connections join provided by the organization behind
 * the service's back: the state 0062 leaves (the service refuses the switch while a personal
 * connection exists).
 */
async function forceOrganizationSide(orgId: string, providerId: string): Promise<string> {
  const configId = await seedModelConfigFor(orgId, providerId);
  await db
    .update(modelConfigs)
    .set({ providedBy: "organization" })
    .where(eq(modelConfigs.id, configId));
  clearResolvedModelCache();
  return configId;
}

function jsonHeaders(ctx: TestContext): Record<string, string> {
  return authHeaders(ctx, { "Content-Type": "application/json" });
}

function createCredential(ctx: TestContext, body: Record<string, unknown>) {
  return app.request(CREDENTIALS, {
    method: "POST",
    headers: jsonHeaders(ctx),
    body: JSON.stringify(body),
  });
}

async function listCredentials(ctx: TestContext): Promise<CredentialRow[]> {
  const res = await app.request(CREDENTIALS, { headers: authHeaders(ctx) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: CredentialRow[] }).data;
}

describe("personal model credentials — routes", () => {
  let admin: TestContext;
  let member: TestContext;
  let otherMember: TestContext;
  let guest: TestContext;

  beforeEach(async () => {
    await truncateAll();
    seedTestModelProviders();
    // Every baseline provider is overridable; this one has a fixed endpoint.
    registerModelProvider({
      providerId: FIXED_KEY_PROVIDER,
      displayName: "Fixed Key Provider",
      iconUrl: "openai",
      apiShape: "openai-completions",
      defaultBaseUrl: FIXED_KEY_BASE_URL,
      baseUrlOverridable: false,
      authMode: "api_key",
      featuredModels: [],
    });
    registerModelProvider({
      providerId: ORG_KEY_PROVIDER,
      displayName: "Fixed Key Provider (organization)",
      iconUrl: "openai",
      apiShape: "openai-completions",
      defaultBaseUrl: FIXED_KEY_BASE_URL,
      baseUrlOverridable: false,
      authMode: "api_key",
      featuredModels: [],
    });
    admin = await createTestContext();
    member = await memberContext(admin, "member");
    otherMember = await memberContext(admin, "member");
    guest = await memberContext(admin, "guest");
    // Personal connections are the subject here: both configurations are provided by members.
    await seedModelConfigFor(admin.orgId, FIXED_KEY_PROVIDER, null, "members");
    await seedModelConfigFor(admin.orgId, OAUTH_PROVIDER, null, "members");
  });

  describe("creating", () => {
    it("a member creates a personal api-key credential owned by itself", async () => {
      const res = await createCredential(member, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-member-personal",
        owner_type: "user",
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as CredentialRow;
      expect(body.owner_type).toBe("user");
      expect(body.owner_id).toBe(member.user.id);
      expect(body.owner_name).toBe(member.user.name);
    });

    it("a guest creates a personal credential", async () => {
      const res = await createCredential(guest, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-guest-personal",
        owner_type: "user",
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as CredentialRow).owner_id).toBe(guest.user.id);
    });

    it("a member cannot create an organization credential", async () => {
      const implicit = await createCredential(member, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-member-org",
      });
      expect(implicit.status).toBe(403);

      const explicit = await createCredential(member, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-member-org",
        owner_type: "org",
      });
      expect(explicit.status).toBe(403);
      expect(await listCredentials(admin)).toHaveLength(0);
    });

    it("a personal credential joins a gateway configuration: the endpoint is the configuration's", async () => {
      const config = await app.request("/api/model-configs", {
        method: "POST",
        headers: jsonHeaders(admin),
        body: JSON.stringify({
          provider_id: CUSTOM_ENDPOINT_PROVIDER,
          base_url: "https://llm.example.test/v1",
          provided_by: "members",
        }),
      });
      expect(config.status).toBe(201);
      const configId = ((await config.json()) as { id: string }).id;

      const res = await createCredential(member, {
        providerId: CUSTOM_ENDPOINT_PROVIDER,
        api_key: "sk-member-custom",
        owner_type: "user",
        config_id: configId,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as CredentialRow & { config_id: string; base_url: string };
      expect(body.owner_id).toBe(member.user.id);
      expect(body.config_id).toBe(configId);
      expect(body.base_url).toBe("https://llm.example.test/v1");

      // Without a configuration a member picks no endpoint of its own.
      const unfiled = await createCredential(member, {
        providerId: CUSTOM_ENDPOINT_PROVIDER,
        api_key: "sk-member-custom",
        owner_type: "user",
      });
      expect(unfiled.status).toBe(400);
      expect(((await unfiled.json()) as { param: string }).param).toBe("config_id");
    });

    it("refuses a connection of the side its configuration is not provided by with 409", async () => {
      const org = await createCredential(admin, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-org-refused",
      });
      expect(org.status).toBe(409);
      // The request names no configuration: the refusal points at no field.
      const orgBody = (await org.json()) as Record<string, unknown>;
      expect(orgBody).toMatchObject({ code: "model_config_provided_by_members" });
      expect(orgBody).not.toHaveProperty("param");

      const configId = await forceOrganizationSide(admin.orgId, FIXED_KEY_PROVIDER);
      const personal = await createCredential(member, {
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-member-off",
        owner_type: "user",
        config_id: configId,
      });
      expect(personal.status).toBe(409);
      expect(await personal.json()).toMatchObject({
        code: "model_config_provided_by_organization",
        param: "config_id",
      });
      expect(
        (
          await createCredential(admin, {
            providerId: FIXED_KEY_PROVIDER,
            api_key: "sk-org-on",
          })
        ).status,
      ).toBe(201);
    });
  });

  describe("visibility", () => {
    it("a member lists only its own credentials, never the organization's", async () => {
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        ownerUserId: null,
        label: "Org key",
        providerId: ORG_KEY_PROVIDER,
        apiKey: "sk-org",
      });
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: otherMember.user.id,
        label: "Other member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-other",
        ownerUserId: otherMember.user.id,
      });

      const labels = (await listCredentials(member)).map((c) => c.label);
      expect(labels).toEqual(["Member key"]);
    });

    it("the admin sees every credential with its owner fields", async () => {
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        ownerUserId: null,
        label: "Org key",
        providerId: ORG_KEY_PROVIDER,
        apiKey: "sk-org",
      });
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });

      const rows = await listCredentials(admin);
      const org = rows.find((c) => c.label === "Org key");
      const personal = rows.find((c) => c.label === "Member key");
      expect(org).toMatchObject({ owner_type: "org", owner_id: null, owner_name: null });
      expect(personal).toMatchObject({
        owner_type: "user",
        owner_id: member.user.id,
        owner_name: member.user.name,
      });
    });
  });

  describe("allowed actions", () => {
    interface ActionRow extends CredentialRow {
      allowed_actions: string[];
    }

    async function listRows(ctx: TestContext): Promise<ActionRow[]> {
      const res = await app.request(CREDENTIALS, { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: ActionRow[] }).data;
    }

    it("the admin sees an organization key as editable, a member's personal one as delete only", async () => {
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        ownerUserId: null,
        label: "Org key",
        providerId: ORG_KEY_PROVIDER,
        apiKey: "sk-org",
      });
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });

      const rows = await listRows(admin);
      const org = rows.find((c) => c.label === "Org key");
      const personal = rows.find((c) => c.label === "Member key");
      expect(org!.allowed_actions).toContain("edit");
      expect(personal!.allowed_actions).toEqual(["delete"]);
      expect(org).not.toHaveProperty("bindable");
    });

    it("a member sees its own personal credential with edit, delete and test", async () => {
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });

      const [own] = await listRows(member);
      expect(own!.allowed_actions).toEqual(["edit", "delete", "test"]);
    });

    it("refuses an api_key on a member's OAuth credential with 400 on param api_key", async () => {
      const id = await createOAuthCredential({
        orgId: admin.orgId,
        userId: member.user.id,
        ownerUserId: member.user.id,
        label: "Member subscription",
        providerId: OAUTH_PROVIDER,
        accessToken: "at-member",
        refreshToken: "rt-member",
      });
      const res = await app.request(`${CREDENTIALS}/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(member),
        body: JSON.stringify({ api_key: "sk-rotated" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; param: string };
      expect(body.code).toBe("invalid_request");
      expect(body.param).toBe("api_key");
    });
  });

  describe("privacy", () => {
    it("an admin sees no email on a member's personal OAuth credential", async () => {
      await createOAuthCredential({
        orgId: admin.orgId,
        userId: member.user.id,
        ownerUserId: member.user.id,
        label: "Member subscription",
        providerId: OAUTH_PROVIDER,
        accessToken: "at-member",
        refreshToken: "rt-member",
        email: "member@example.test",
      });

      const adminRows = await listCredentials(admin);
      expect(adminRows.find((c) => c.label === "Member subscription")).toMatchObject({
        owner_id: member.user.id,
        oauth_email: null,
      });

      const ownRows = await listCredentials(member);
      expect(ownRows.find((c) => c.label === "Member subscription")).toMatchObject({
        oauth_email: "member@example.test",
      });
    });

    it("a personal label does not suffix a label held by another member's personal credential", async () => {
      await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: otherMember.user.id,
        label: "Shared label",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-other",
        ownerUserId: otherMember.user.id,
      });

      const res = await createCredential(member, {
        label: "Shared label",
        providerId: FIXED_KEY_PROVIDER,
        api_key: "sk-member-same-label",
        owner_type: "user",
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as CredentialRow).label).toBe("Shared label");
    });
  });

  describe("editing and deleting", () => {
    it("a member edits its own personal credential", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Before",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });
      const res = await app.request(`${CREDENTIALS}/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(member),
        body: JSON.stringify({ label: "After" }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as CredentialRow).label).toBe("After");
    });

    it("a member cannot edit or delete another member's credential: 404, and it survives", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: otherMember.user.id,
        label: "Other member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-other",
        ownerUserId: otherMember.user.id,
      });

      const patch = await app.request(`${CREDENTIALS}/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(member),
        body: JSON.stringify({ label: "Hijacked" }),
      });
      expect(patch.status).toBe(404);

      const del = await app.request(`${CREDENTIALS}/${id}`, {
        method: "DELETE",
        headers: authHeaders(member),
      });
      expect(del.status).toBe(404);

      const remaining = await listCredentials(otherMember);
      expect(remaining.map((c) => c.label)).toEqual(["Other member key"]);
    });

    it("a member cannot edit or delete an organization credential: 404", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        ownerUserId: null,
        label: "Org key",
        providerId: ORG_KEY_PROVIDER,
        apiKey: "sk-org",
      });

      const patch = await app.request(`${CREDENTIALS}/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(member),
        body: JSON.stringify({ label: "Renamed" }),
      });
      expect(patch.status).toBe(404);

      const del = await app.request(`${CREDENTIALS}/${id}`, {
        method: "DELETE",
        headers: authHeaders(member),
      });
      expect(del.status).toBe(404);
    });

    it("the admin deletes a member's personal credential (break-glass)", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });

      const res = await app.request(`${CREDENTIALS}/${id}`, {
        method: "DELETE",
        headers: authHeaders(admin),
      });
      expect(res.status).toBe(204);
      expect(await listCredentials(admin)).toHaveLength(0);
    });

    it("a member deletes its own personal credential", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });

      const res = await app.request(`${CREDENTIALS}/${id}`, {
        method: "DELETE",
        headers: authHeaders(member),
      });
      expect(res.status).toBe(204);
    });
  });

  describe("testing a credential", () => {
    const probe = (ctx: TestContext, id: string) =>
      app.request(`${CREDENTIALS}/${id}/test`, { method: "POST", headers: authHeaders(ctx) });

    const orgKey = () =>
      createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        ownerUserId: null,
        label: "Org key",
        providerId: ORG_KEY_PROVIDER,
        apiKey: "sk-org",
      });

    it("a member with connect gets 404 testing an organization credential", async () => {
      const res = await probe(member, await orgKey());
      expect(res.status).toBe(404);
    });

    it("an admin tests an organization credential", async () => {
      const res = await probe(admin, await orgKey());
      expect(res.status).toBe(200);
      expect(((await res.json()) as { error: string }).error).toBe("BLOCKED_URL");
    });

    it("a member tests its own personal credential", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });
      const res = await probe(member, id);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { error: string }).error).toBe("BLOCKED_URL");
    });

    it("a member gets 404 testing another member's personal credential", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: otherMember.user.id,
        label: "Other member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-other",
        ownerUserId: otherMember.user.id,
      });
      expect((await probe(member, id)).status).toBe(404);
    });

    it("a configuration provided by the organization refuses probes that spend a member's personal key", async () => {
      const id = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: member.user.id,
        label: "Member key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-member",
        ownerUserId: member.user.id,
      });
      // `discover` needs org write, and a personal credential is visible to its owner alone.
      const adminOwn = await createApiKeyCredential({
        mayCreateConfig: true,
        orgId: admin.orgId,
        userId: admin.user.id,
        label: "Admin key",
        providerId: FIXED_KEY_PROVIDER,
        apiKey: "sk-admin",
        ownerUserId: admin.user.id,
      });
      await forceOrganizationSide(admin.orgId, FIXED_KEY_PROVIDER);

      const own = await probe(member, id);
      expect(own.status).toBe(409);
      // The credential is in the path, not the body: no field to point at.
      const ownBody = (await own.json()) as Record<string, unknown>;
      expect(ownBody).toMatchObject({ code: "model_config_provided_by_organization" });
      expect(ownBody).not.toHaveProperty("param");

      const inline = await app.request(`${CREDENTIALS}/test`, {
        method: "POST",
        headers: jsonHeaders(member),
        body: JSON.stringify({
          providerId: FIXED_KEY_PROVIDER,
          base_url: FIXED_KEY_BASE_URL,
          credentialId: id,
        }),
      });
      expect(inline.status).toBe(409);
      expect(await inline.json()).toMatchObject({
        code: "model_config_provided_by_organization",
        param: "credentialId",
      });

      const discover = await app.request(`${CREDENTIALS}/discover`, {
        method: "POST",
        headers: jsonHeaders(admin),
        body: JSON.stringify({ credentialId: adminOwn }),
      });
      expect(discover.status).toBe(409);
      expect(await discover.json()).toMatchObject({
        code: "model_config_provided_by_organization",
        param: "credentialId",
      });

      expect((await probe(admin, await orgKey())).status).toBe(200);
    });

    it("the inline test treats an organization credential as absent for a member", async () => {
      const id = await orgKey();
      const inline = (ctx: TestContext) =>
        app.request(`${CREDENTIALS}/test`, {
          method: "POST",
          headers: jsonHeaders(ctx),
          body: JSON.stringify({
            providerId: ORG_KEY_PROVIDER,
            base_url: FIXED_KEY_BASE_URL,
            credentialId: id,
          }),
        });

      // No key of its own: the organization credential is not usable by a member.
      const memberRes = await inline(member);
      expect(memberRes.status).toBe(400);
      expect(((await memberRes.json()) as { param: string }).param).toBe("api_key");

      const adminRes = await inline(admin);
      expect(adminRes.status).toBe(200);
      expect(((await adminRes.json()) as { error: string }).error).toBe("BLOCKED_URL");
    });
  });

  describe("subscription pairings", () => {
    it("a member mints a pairing; another member cannot read or cancel it", async () => {
      const mint = await app.request(PAIRINGS, {
        method: "POST",
        headers: jsonHeaders(member),
        body: JSON.stringify({ providerId: OAUTH_PROVIDER, owner_type: "user" }),
      });
      expect(mint.status).toBe(201);
      const { id } = (await mint.json()) as { id: string };

      const foreignRead = await app.request(`${PAIRINGS}/${id}`, {
        headers: authHeaders(otherMember),
      });
      expect(foreignRead.status).toBe(404);

      await app.request(`${PAIRINGS}/${id}`, {
        method: "DELETE",
        headers: authHeaders(otherMember),
      });
      const ownRead = await app.request(`${PAIRINGS}/${id}`, {
        headers: authHeaders(member),
      });
      expect(ownRead.status).toBe(200);
      expect(((await ownRead.json()) as { status: string }).status).toBe("pending");
    });

    it("a configuration provided by the organization refuses a personal pairing mint with 409", async () => {
      // `test-oauth` joins its family's (openai) configuration.
      await forceOrganizationSide(admin.orgId, OAUTH_PROVIDER);
      const res = await app.request(PAIRINGS, {
        method: "POST",
        headers: jsonHeaders(member),
        body: JSON.stringify({ providerId: OAUTH_PROVIDER, owner_type: "user" }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe(
        "model_config_provided_by_organization",
      );
    });

    it("a reconnect pairing must target the caller's own subscription", async () => {
      const subscriptionId = await createOAuthCredential({
        orgId: admin.orgId,
        userId: otherMember.user.id,
        ownerUserId: otherMember.user.id,
        label: "Other subscription",
        providerId: OAUTH_PROVIDER,
        accessToken: "at-other",
        refreshToken: "rt-other",
      });

      const foreign = await app.request(PAIRINGS, {
        method: "POST",
        headers: jsonHeaders(member),
        body: JSON.stringify({
          providerId: OAUTH_PROVIDER,
          credentialId: subscriptionId,
        }),
      });
      expect(foreign.status).toBe(404);

      const ownId = await createOAuthCredential({
        orgId: admin.orgId,
        userId: member.user.id,
        ownerUserId: member.user.id,
        label: "Own subscription",
        providerId: OAUTH_PROVIDER,
        accessToken: "at-own",
        refreshToken: "rt-own",
      });
      const own = await app.request(PAIRINGS, {
        method: "POST",
        headers: jsonHeaders(member),
        body: JSON.stringify({
          providerId: OAUTH_PROVIDER,
          credentialId: ownId,
        }),
      });
      expect(own.status).toBe(201);
    });
  });
});
