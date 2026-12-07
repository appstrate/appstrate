// SPDX-License-Identifier: Apache-2.0

/**
 * HTTP surface of the organization's view of the integration OAuth clients: `/api/org-integrations/*`
 * (every client, the org default) next to the space routes that create and govern them. A client
 * is registered in a space (its home) and reaches the organization through its access, so there is
 * no organization-level create/edit/delete/promote route (404). The resolution cascade itself is
 * covered by `test/integration/services/integration-org-clients.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, desc, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { personalOf } from "../../helpers/personal-space.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { auditEvents, integrationOauthClients } from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { __resetSystemIntegrationsForTest } from "../../../src/services/integration-client-registry.ts";
import { getApiKeyAllowedScopes } from "../../../src/lib/permissions.ts";

const app = getTestApp();

const delivery = {
  http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
};

function oauthManifest(name: string): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "0.1.0",
    display_name: "Gmail",
    description: "Gmail integration",
    source: {
      kind: "local",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: { command: "node", args: ["server/index.js"] },
      },
    },
    auths: {
      google: {
        type: "oauth2",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        required_scopes: ["openid", "email"],
        authorized_uris: ["https://www.googleapis.com/**"],
        delivery,
      },
    },
  } as unknown as IntegrationManifest;
}

/** Remote MCP auth whose client is auto-provisioned (DCR/CIMD) — space-only. */
function remoteMcpManifest(name: string): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "1.0.0",
    display_name: "Remote MCP",
    description: "Remote MCP integration",
    source: {
      kind: "remote",
      remote: { url: "https://mcp.invalid/mcp", transport: "streamable-http" },
    },
    auths: {
      oauth: {
        type: "oauth2",
        issuer: "https://mcp.invalid",
        token_endpoint_auth_method: "none",
        required_scopes: ["read"],
        authorized_uris: ["https://mcp.invalid/**"],
        delivery,
      },
    },
  } as unknown as IntegrationManifest;
}

async function seedIntegration(orgId: string, manifest: IntegrationManifest) {
  await seedPackage({
    id: manifest.name,
    orgId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
  });
}

interface Descriptor {
  client_ref: string;
  client_id: string;
  home_space_id: string;
  all_personal_spaces: boolean;
  all_team_spaces: boolean;
  default_in_space_ids?: string[];
}

/** The access that reaches every space of the organization: the org-default-eligible reach. */
const WHOLE_ORG = { all_personal_spaces: true, all_team_spaces: true, space_ids: [] } as const;

interface ClientList {
  data: Descriptor[];
  default: { client_ref: string; inherited: boolean } | null;
  org_default_ref: string | null;
}

const ORG_BASE = "/api/org-integrations/@myorg/gmail";
const SPACE_BASE = "/api/integrations/@myorg/gmail";

describe("/api/org-integrations — org-level OAuth clients", () => {
  let ctx: TestContext;
  let json: Record<string, string>;
  let spaceJson: Record<string, string>;

  beforeEach(async () => {
    await truncateAll();
    __resetSystemIntegrationsForTest();
    ctx = await createTestContext({ orgSlug: "myorg" });
    json = orgOnlyHeaders(ctx, { "Content-Type": "application/json" });
    spaceJson = authHeaders(ctx, { "Content-Type": "application/json" });
    await seedIntegration(ctx.orgId, oauthManifest("@myorg/gmail"));
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  /** Register a client reaching every space, homed in `spaceHeaders`' space (the default space). */
  async function createOrgClient(
    clientId: string,
    headers: Record<string, string> = spaceJson,
  ): Promise<string> {
    const res = await app.request(`${SPACE_BASE}/auths/google/oauth-clients`, {
      method: "POST",
      headers,
      body: JSON.stringify({ client_id: clientId, client_secret: "s3cret", access: WHOLE_ORG }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as {
      id: string;
      access: { all_personal_spaces: boolean; all_team_spaces: boolean; space_ids: string[] };
      allowed_actions: string[];
    };
    expect(body.access).toEqual({
      all_personal_spaces: true,
      all_team_spaces: true,
      space_ids: [],
    });
    expect(body.allowed_actions).toEqual(["edit", "delete", "manage_access"]);
    return body.id;
  }

  /** Register a home-only client in the default space. */
  async function createSpaceClient(clientId: string): Promise<string> {
    const res = await app.request(`${SPACE_BASE}/auths/google/oauth-clients`, {
      method: "POST",
      headers: spaceJson,
      body: JSON.stringify({ client_id: clientId, client_secret: "s3cret" }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function envelope(url: string, headers: Record<string, string>): Promise<ClientList> {
    const res = await app.request(url, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as ClientList;
  }

  const orgEnvelope = () => envelope(`${ORG_BASE}/auths/google/clients`, orgOnlyHeaders(ctx));
  const spaceEnvelope = () => envelope(`${SPACE_BASE}/auths/google/clients`, authHeaders(ctx));
  const listOrg = async () => (await orgEnvelope()).data;
  /** The `after` payload of the latest set-default audit row. */
  async function lastSetDefaultAudit(): Promise<unknown> {
    const rows = await db
      .select({ after: auditEvents.after, spaceId: auditEvents.spaceId })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.default_client.set"),
        ),
      )
      .orderBy(desc(auditEvents.createdAt));
    return rows[0];
  }

  const putDefault = (base: string, headers: Record<string, string>, clientRef: string | null) =>
    app.request(`${base}/auths/google/default-client`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ client_ref: clientRef }),
    });

  it("registers clients reaching the organization, lists them all, sets the default, rotates and deletes", async () => {
    const a = await createOrgClient("org-a");
    const b = await createOrgClient("org-b");
    expect(await orgEnvelope()).toMatchObject({
      data: [
        {
          client_ref: a,
          client_id: "org-a",
          home_space_id: ctx.defaultSpaceId,
          access: WHOLE_ORG,
        },
        { client_ref: b, client_id: "org-b", access: WHOLE_ORG },
      ],
      default: { client_ref: a, inherited: false },
      org_default_ref: a,
    });

    const setDefault = await putDefault(ORG_BASE, json, b);
    expect(setDefault.status).toBe(200);
    expect(await setDefault.json()).toMatchObject({
      default: { client_ref: b, inherited: false },
      org_default_ref: b,
    });
    expect(await lastSetDefaultAudit()).toEqual({
      after: { clientRef: b, level: "org" },
      spaceId: null,
    });

    // An org-axis client is governed by org-integrations:configure, wherever it is homed.
    const rotated = await app.request(`${SPACE_BASE}/oauth-clients/${a}`, {
      method: "PATCH",
      headers: spaceJson,
      body: JSON.stringify({ client_secret: "rotated" }),
    });
    expect(rotated.status).toBe(200);
    expect(((await rotated.json()) as { client_id: string }).client_id).toBe("org-a");
    const renamed = await app.request(`${SPACE_BASE}/oauth-clients/${a}`, {
      method: "PATCH",
      headers: spaceJson,
      body: JSON.stringify({ client_id: "org-a-2" }),
    });
    await expectRejectedField(renamed, "client_id");

    const deleted = await app.request(`${SPACE_BASE}/oauth-clients/${a}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(deleted.status).toBe(204);
    expect((await listOrg()).map((c) => c.client_ref)).toEqual([b]);

    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.oauth_client.deleted"),
        ),
      );
    expect(audit?.spaceId).toBe(ctx.defaultSpaceId);
    expect(audit?.after).toMatchObject({ deletedConnections: 0 });
  });

  it("serves no organization-level client create, edit, delete or promote (404)", async () => {
    const a = await createOrgClient("org-a");
    const body = JSON.stringify({ client_id: "x", client_secret: "y" });
    const attempts: Array<[string, string]> = [
      ["POST", `${ORG_BASE}/auths/google/oauth-clients`],
      ["PATCH", `${ORG_BASE}/oauth-clients/${a}`],
      ["DELETE", `${ORG_BASE}/oauth-clients/${a}`],
      ["POST", `${SPACE_BASE}/oauth-clients/${a}/promote`],
      ["POST", `${ORG_BASE}/oauth-clients/${a}/promote`],
    ];
    for (const [method, url] of attempts) {
      const res = await app.request(url, { method, headers: spaceJson, body });
      expect(res.status, `${method} ${url} ${await res.clone().text()}`).toBe(404);
    }
    expect(await db.select().from(integrationOauthClients)).toHaveLength(1);
  });

  // The route-only UUID guard and the HTTP mapping of a refusal, once.
  it("maps refusals to 404/400 on the space routes", async () => {
    await seedIntegration(ctx.orgId, remoteMcpManifest("@myorg/remote-mcp"));
    const badId = await app.request(`${SPACE_BASE}/oauth-clients/not-a-uuid`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(badId.status).toBe(404);
    const badAccess = await app.request(`${SPACE_BASE}/oauth-clients/not-a-uuid/access`, {
      method: "PUT",
      headers: spaceJson,
      body: JSON.stringify(WHOLE_ORG),
    });
    expect(badAccess.status).toBe(404);
    const spaceAuto = await app.request(
      "/api/integrations/@myorg/remote-mcp/auths/oauth/oauth-clients",
      {
        method: "POST",
        headers: spaceJson,
        body: JSON.stringify({ client_id: "x", client_secret: "y" }),
      },
    );
    expect(spaceAuto.status).toBe(400);
    expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
  });

  it("forbids a member session (403)", async () => {
    const orgClient = await createOrgClient("org-a");
    const member = await memberContext(ctx, "member");
    const headers = orgOnlyHeaders(member, { "Content-Type": "application/json" });

    expect((await app.request(`${ORG_BASE}/auths/google/clients`, { headers })).status).toBe(403);
    expect((await putDefault(ORG_BASE, headers, orgClient)).status).toBe(403);
    expect((await orgEnvelope()).org_default_ref).toBe(orgClient);
  });

  it("forbids an owner-minted max-scope API key (session-only permission, 403)", async () => {
    const orgClient = await createOrgClient("org-app");
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: [...getApiKeyAllowedScopes()],
    });
    const asKey = { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" };

    // Control: the key authenticates and reaches the space level.
    expect(
      (await app.request(`${SPACE_BASE}/auths/google/clients`, { headers: asKey })).status,
    ).toBe(200);
    expect((await app.request(`${ORG_BASE}/auths/google/clients`, { headers: asKey })).status).toBe(
      403,
    );
    expect((await putDefault(ORG_BASE, asKey, orgClient)).status).toBe(403);
    // An org-axis client is governed at the org level: the key cannot delete it from its space.
    const deleted = await app.request(`${SPACE_BASE}/oauth-clients/${orgClient}`, {
      method: "DELETE",
      headers: asKey,
    });
    expect(deleted.status).toBe(403);
    expect(await db.select().from(integrationOauthClients)).toHaveLength(1);
  });

  it("a space chooses an org client; the org list names the choosing space, and null inherits again", async () => {
    const a = await createOrgClient("org-a");
    const b = await createOrgClient("org-b");
    // `a` became the org default: the default space it is registered in inherits it, and so does
    // every other space, with no choice of its own.
    expect((await listOrg()).find((c) => c.client_ref === a)?.default_in_space_ids).toEqual([]);

    const chosen = await putDefault(SPACE_BASE, spaceJson, b);
    expect(chosen.status).toBe(200);
    const chosenList = (await chosen.json()) as ClientList;
    expect(chosenList.default).toEqual({ client_ref: b, inherited: false });
    expect(chosenList.org_default_ref).toBe(a);
    expect(await lastSetDefaultAudit()).toEqual({
      after: { clientRef: b, level: "space" },
      spaceId: ctx.defaultSpaceId,
    });
    // The org default itself did not move; the org list says who chose what.
    const orgList = await orgEnvelope();
    expect(orgList.org_default_ref).toBe(a);
    expect(orgList.data.find((c) => c.client_ref === a)).toMatchObject({
      default_in_space_ids: [],
    });
    expect(orgList.data.find((c) => c.client_ref === b)).toMatchObject({
      default_in_space_ids: [ctx.defaultSpaceId],
    });
    const connect = await app.request(`${SPACE_BASE}/auths/google/connect/oauth2`, {
      method: "POST",
      headers: spaceJson,
      body: "{}",
    });
    expect(
      new URL(((await connect.json()) as { auth_url: string }).auth_url).searchParams.get(
        "client_id",
      ),
    ).toBe("org-b");

    const inherit = await putDefault(SPACE_BASE, spaceJson, null);
    expect(inherit.status).toBe(200);
    const inherited = (await inherit.json()) as { default: unknown; org_default_ref: unknown };
    expect(inherited.default).toEqual({ client_ref: a, inherited: true });
    expect(inherited.org_default_ref).toBe(a);
    expect(await lastSetDefaultAudit()).toEqual({
      after: { clientRef: null, level: "space" },
      spaceId: ctx.defaultSpaceId,
    });
    expect((await listOrg()).every((c) => c.default_in_space_ids!.length === 0)).toBe(true);
  });

  it("the org list names no space the caller cannot see: another member's personal space", async () => {
    await createOrgClient("org-a");
    const b = await createOrgClient("org-b");
    const member = await memberContext(ctx, "member");
    const personal = (await personalOf(member)).id;
    await seedSpaceClientChoice(personal, "@myorg/gmail", "google", b);
    expect((await putDefault(SPACE_BASE, spaceJson, b)).status).toBe(200);
    expect((await listOrg()).find((c) => c.client_ref === b)?.default_in_space_ids).toEqual([
      ctx.defaultSpaceId,
    ]);
  });

  it("a space drops its choice at any time: its default is then resolved when read", async () => {
    const own = await createSpaceClient("space-app");
    await putDefault(SPACE_BASE, spaceJson, own);
    expect((await spaceEnvelope()).default).toEqual({ client_ref: own, inherited: false });
    expect((await putDefault(SPACE_BASE, spaceJson, null)).status).toBe(200);
    expect((await spaceEnvelope()).default).toEqual({ client_ref: own, inherited: true });
    // An org default reaching the space wins over the space's own client.
    const orgClient = await createOrgClient("org-app");
    expect((await spaceEnvelope()).default).toEqual({ client_ref: orgClient, inherited: true });
  });

  it("deleting a space's chosen client clears the choice: the space resolves to the one left", async () => {
    const chosen = await createSpaceClient("space-1");
    const other = await createSpaceClient("space-2");
    // Two clients and no choice: no default until the space chooses.
    expect((await spaceEnvelope()).default).toBeNull();
    await putDefault(SPACE_BASE, spaceJson, chosen);
    expect((await spaceEnvelope()).default).toEqual({ client_ref: chosen, inherited: false });
    const deleted = await app.request(`${SPACE_BASE}/oauth-clients/${chosen}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(deleted.status).toBe(204);
    expect((await spaceEnvelope()).default).toEqual({ client_ref: other, inherited: true });
  });

  it("deleting the last org client leaves a space reached by several clients and no choice without a default", async () => {
    const orgClient = await createOrgClient("org-app");
    await createSpaceClient("space-1");
    await createSpaceClient("space-2");
    expect((await spaceEnvelope()).default).toEqual({ client_ref: orgClient, inherited: true });
    const res = await app.request(`${SPACE_BASE}/oauth-clients/${orgClient}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(204);
    expect(await spaceEnvelope()).toMatchObject({ default: null, org_default_ref: null });
  });

  it("the org default cannot be cleared: null is a 400 on the org route", async () => {
    await createOrgClient("org-a");
    expect((await putDefault(ORG_BASE, json, null)).status).toBe(400);
  });

  it("the org default refuses a client that does not reach every space (400)", async () => {
    await createOrgClient("org-a");
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    const teams = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: "@myorg/gmail",
      authKey: "google",
      access: { allTeamSpaces: true },
    });
    const chosen = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: "@myorg/gmail",
      authKey: "google",
      access: { spaceIds: [team.id] },
    });
    const homeOnly = await createSpaceClient("space-only");
    for (const narrow of [teams, chosen, homeOnly]) {
      const res = await putDefault(ORG_BASE, json, narrow);
      expect(res.status, narrow).toBe(400);
    }
    expect((await orgEnvelope()).org_default_ref).not.toBeNull();
  });

  it("refuses deleting the org default while other org-reaching clients exist (409 default_client_in_use)", async () => {
    const a = await createOrgClient("org-a");
    const b = await createOrgClient("org-b");
    const del = (id: string) =>
      app.request(`${SPACE_BASE}/oauth-clients/${id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
    const blocked = await del(a);
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { code: string }).code).toBe("default_client_in_use");
    expect((await putDefault(ORG_BASE, json, b)).status).toBe(200);
    for (const id of [a, b]) expect((await del(id)).status).toBe(204);
  });

  it("a space with no client of its own lists and connects with the org client homed elsewhere", async () => {
    const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
    const teamJson = authHeaders(
      { ...ctx, defaultSpaceId: team.id },
      { "Content-Type": "application/json" },
    );
    // Homed in the team space, where the integration is placed.
    await seedSpacePackage(team.id, "@myorg/gmail");
    const orgClient = await createOrgClient("org-app", teamJson);

    const listed = await spaceEnvelope();
    expect(listed).toMatchObject({
      data: [{ client_ref: orgClient, home_space_id: team.id }],
      default: { client_ref: orgClient, inherited: true },
      org_default_ref: orgClient,
    });

    const res = await app.request(`${SPACE_BASE}/auths/google/connect/oauth2`, {
      method: "POST",
      headers: spaceJson,
      body: "{}",
    });
    expect(res.status).toBe(200);
    const url = new URL(((await res.json()) as { auth_url: string }).auth_url);
    expect(url.searchParams.get("client_id")).toBe("org-app");
  });
});
