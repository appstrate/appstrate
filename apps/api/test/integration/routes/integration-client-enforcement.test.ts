// SPDX-License-Identifier: Apache-2.0

/**
 * The organization enforces its default OAuth client
 * (`PUT /api/org-integrations/.../default-client/enforcement`): every space connects through it,
 * whatever door and credential start the connect, and no space registers or chooses another.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, desc, eq, isNull } from "drizzle-orm";
import { auditEvents, integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
  seedSpacePackage,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { oauthStateStore } from "../../../src/services/connect/oauth-state-store.ts";

const INTEGRATION = "@myorg/enforced";
const AUTH = "google";
const ORG_BASE = `/api/org-integrations/${INTEGRATION}/auths/${AUTH}`;
const SPACE_BASE = `/api/integrations/${INTEGRATION}/auths/${AUTH}`;
const app = getTestApp();

let ctx: TestContext;
let orgDefault: string;
let orgOther: string;
let spaceClient: string;

const seedClient = (spaceId: string | null, clientId: string, isDefault = false) =>
  seedOAuthClient({
    orgId: ctx.orgId,
    spaceId,
    integrationId: INTEGRATION,
    authKey: AUTH,
    clientId,
    isDefault,
  });

function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return app.request(path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const enforce = (enforced: boolean, headers = orgOnlyHeaders(ctx)) =>
  send("PUT", `${ORG_BASE}/default-client/enforcement`, headers, { enforced });

const connect = (door: "oauth2" | "session", headers: Record<string, string>, body: unknown = {}) =>
  send("POST", `${SPACE_BASE}/connect/${door}`, headers, body);

const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

const stateClient = async (res: Response) =>
  (await oauthStateStore.get(((await res.json()) as { state: string }).state))?.integration
    ?.clientRef;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: localIntegrationManifest({
      name: INTEGRATION,
      version: "0.1.0",
      auths: {
        [AUTH]: {
          type: "oauth2",
          authorizationEndpoint: "https://accounts.example.com/authorize",
          tokenEndpoint: "https://accounts.example.com/token",
          requiredScopes: ["openid"],
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "access_token",
          }),
        },
      },
    }),
    homeSpaceId: ctx.defaultSpaceId,
  });
  await seedSpacePackage(ctx.defaultSpaceId, INTEGRATION);
  orgDefault = await seedClient(null, "org-default", true);
  orgOther = await seedClient(null, "org-other");
  // The space holds a client of its own and chose it.
  spaceClient = await seedClient(ctx.defaultSpaceId, "space-own");
  await seedSpaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH, spaceClient);
});

describe("enforcing and releasing", () => {
  it("enforces the org default, reports what it overrides, and audits the write", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await seedSpaceClientChoice(other.id, INTEGRATION, AUTH, orgOther);
    await db.insert(integrationConnections).values({
      integrationId: INTEGRATION,
      authKey: AUTH,
      accountId: "a@example.test",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
      clientRef: spaceClient,
      label: "Connexion",
    });

    const before = await send("GET", `${ORG_BASE}/clients`, orgOnlyHeaders(ctx));
    expect(await before.json()).toMatchObject({
      default_enforced: false,
      off_default: { space_count: 2, connection_count: 1 },
    });

    const res = await enforce(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      default: { client_ref: orgDefault, inherited: false },
      default_enforced: true,
      off_default: { space_count: 2, connection_count: 1 },
    });
    const [audit] = await db
      .select({ after: auditEvents.after, spaceId: auditEvents.spaceId })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.default_client.enforcement_set"),
        ),
      )
      .orderBy(desc(auditEvents.createdAt))
      .limit(1);
    expect(audit).toEqual({ after: { enforced: true, clientRef: orgDefault }, spaceId: null });

    // The space list reports the org default as the effective one; its stored choice is kept.
    const spaceList = await send("GET", `${SPACE_BASE}/clients`, authHeaders(ctx));
    expect(await spaceList.json()).toMatchObject({
      default: { client_ref: orgDefault, inherited: true },
      default_enforced: true,
    });
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(spaceClient);
  });

  it("releasing restores each space's stored choice", async () => {
    await enforce(true);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(orgDefault);
    expect((await enforce(false)).status).toBe(200);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(spaceClient);
    const list = await send("GET", `${SPACE_BASE}/clients`, authHeaders(ctx));
    expect(await list.json()).toMatchObject({
      default: { client_ref: spaceClient, inherited: false },
      default_enforced: false,
    });
  });

  it("follows the default when another org client becomes it", async () => {
    await enforce(true);
    const moved = await send("PUT", `${ORG_BASE}/default-client`, orgOnlyHeaders(ctx), {
      client_ref: orgOther,
    });
    expect(await moved.json()).toMatchObject({ org_default_ref: orgOther, default_enforced: true });
    const flags = await db
      .select({ id: integrationOauthClients.id, enforced: integrationOauthClients.defaultEnforced })
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.defaultEnforced, true));
    expect(flags).toEqual([{ id: orgOther, enforced: true }]);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(orgOther);
  });

  it("refuses to enforce a default the org does not have (409)", async () => {
    await db.delete(integrationOauthClients).where(isNull(integrationOauthClients.spaceId));
    const res = await enforce(true);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("oauth_client_default_missing");
  });

  it("asks org-integrations:configure (403 for a space administrator)", async () => {
    const member = await memberHolding(ctx, ["integrations:configure", "integrations:connect"]);
    const res = await enforce(true, orgOnlyHeaders(member));
    expect(res.status).toBe(403);
  });

  it("refuses a body that is not exactly { enforced } (400)", async () => {
    for (const body of [{}, { enforced: "yes" }, { enforced: true, client_ref: orgDefault }]) {
      const res = await send(
        "PUT",
        `${ORG_BASE}/default-client/enforcement`,
        orgOnlyHeaders(ctx),
        body,
      );
      expect(res.status).toBe(400);
    }
  });
});

describe("while enforced", () => {
  beforeEach(async () => {
    expect((await enforce(true)).status).toBe(200);
  });

  /** Every credential that reaches a connect door, each holding the right to choose a client. */
  const CREDENTIALS: Record<string, () => Promise<Record<string, string>>> = {
    "a session": async () => authHeaders(ctx),
    "the chat's loopback bearer": async () => ({
      ...loopbackHeaders(ctx, ctx.orgId, {
        orgRole: "owner",
        permissions: ["integrations:connect", "integrations:configure"],
        spaceIds: [ctx.defaultSpaceId],
      }),
      "X-Space-Id": ctx.defaultSpaceId,
    }),
    "an MCP instance token": async () => ({
      ...(await mcpInstanceDispatchHeaders(app, ctx)),
      "X-Space-Id": ctx.defaultSpaceId,
    }),
  };

  for (const [credential, headers] of Object.entries(CREDENTIALS)) {
    it(`refuses another client chosen with ${credential}, on both doors (409)`, async () => {
      const sent = await headers();
      for (const door of ["oauth2", "session"] as const) {
        for (const clientRef of [orgOther, spaceClient]) {
          const res = await connect(door, sent, { client_ref: clientRef });
          expect([door, clientRef, res.status]).toEqual([door, clientRef, 409]);
          expect(await codeOf(res)).toBe("oauth_client_enforced");
        }
        // Naming the enforced client itself is no override.
        const same = await connect(door, sent, { client_ref: orgDefault });
        expect([door, same.status]).toEqual([door, 200]);
      }
    });

    it(`connects through the org default with ${credential}, whatever the space chose`, async () => {
      const res = await connect("oauth2", await headers());
      expect(res.status).toBe(200);
      expect(await stateClient(res)).toBe(orgDefault);
    });
  }

  it("reconnects a connection another client minted through the org default", async () => {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: AUTH,
        accountId: "a@example.test",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
        clientRef: spaceClient,
        label: "Connexion",
      })
      .returning();
    const res = await connect("oauth2", authHeaders(ctx), { connection_id: row!.id });
    expect(res.status).toBe(200);
    expect(await stateClient(res)).toBe(orgDefault);
  });

  it("refuses a space default, set or dropped (409), and keeps the stored choice", async () => {
    for (const clientRef of [orgOther, spaceClient, null]) {
      const res = await send("PUT", `${SPACE_BASE}/default-client`, authHeaders(ctx), {
        client_ref: clientRef,
      });
      expect([clientRef, res.status]).toEqual([clientRef, 409]);
      expect(await codeOf(res)).toBe("oauth_client_enforced");
    }
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(spaceClient);
  });

  it("refuses registering a space client (409), and still registers an org one", async () => {
    const body = { client_id: "new", client_secret: "secret" };
    const inSpace = await send("POST", `${SPACE_BASE}/oauth-clients`, authHeaders(ctx), body);
    expect(inSpace.status).toBe(409);
    expect(await codeOf(inSpace)).toBe("oauth_client_enforced");
    const inOrg = await send("POST", `${ORG_BASE}/oauth-clients`, orgOnlyHeaders(ctx), body);
    expect(inOrg.status).toBe(201);
    // The enforced default stays the default.
    const list = await send("GET", `${ORG_BASE}/clients`, orgOnlyHeaders(ctx));
    expect(await list.json()).toMatchObject({
      org_default_ref: orgDefault,
      default_enforced: true,
    });
  });

  it("still deletes a space client, the cleanup an administrator needs", async () => {
    const res = await send(
      "DELETE",
      `/api/integrations/${INTEGRATION}/oauth-clients/${spaceClient}`,
      authHeaders(ctx),
    );
    expect(res.status).toBe(204);
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBeUndefined();
  });
});
