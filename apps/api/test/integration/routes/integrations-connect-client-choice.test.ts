// SPDX-License-Identifier: Apache-2.0

/**
 * Choosing the OAuth client of one connect (`client_ref` on `connect/oauth2` and `connect/session`):
 * honoured only for who manages the target's OAuth clients, validated as a default would be, and
 * carried through the signed hosted session to the OAuth state.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpacePackage,
  WHOLE_ORG_ACCESS,
  type SeedClientAccess,
} from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import { oauthStateStore } from "../../../src/services/connect/oauth-state-store.ts";

const INTEGRATION = "@myorg/choice";
const AUTOPROV = "@myorg/choice-remote";
const SYSTEM_ID = "choice-system";
const app = getTestApp();

const delivery = httpHeaderDelivery({
  name: "Authorization",
  prefix: "Bearer ",
  field: "access_token",
});

let ctx: TestContext;

/** A client homed in `homeSpaceId` (the default space when omitted), home-only unless `wholeOrg`. */
function seedClient(opts: {
  homeSpaceId?: string;
  wholeOrg?: boolean;
  access?: SeedClientAccess;
  clientId: string | null;
  isDefault?: boolean;
  systemClientRef?: string;
}): Promise<string> {
  const { wholeOrg, ...rest } = opts;
  return seedOAuthClient({
    ...rest,
    ...(wholeOrg ? { access: WHOLE_ORG_ACCESS } : {}),
    orgId: ctx.orgId,
    integrationId: INTEGRATION,
    authKey: "google",
  });
}

async function seedRow(spaceId: string | null, userId: string, clientRef?: string) {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: "google",
      accountId: "member@example.test",
      orgId: ctx.orgId,
      spaceId,
      originSpaceId: spaceId === null ? ctx.defaultSpaceId : null,
      userId,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "old" } }),
      clientRef: clientRef ?? null,
      label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
    })
    .returning();
  return row!;
}

function post(
  door: "oauth2" | "session",
  headers: Record<string, string>,
  body: unknown,
  integration = INTEGRATION,
) {
  return app.request(`/api/integrations/${integration}/auths/google/connect/${door}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const stateRecord = async (res: Response) =>
  oauthStateStore.get(((await res.json()) as { state: string }).state);

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
  const manifest = localIntegrationManifest({
    name: INTEGRATION,
    version: "0.1.0",
    auths: {
      google: {
        type: "oauth2",
        authorizationEndpoint: "https://accounts.example.com/authorize",
        tokenEndpoint: "https://accounts.example.com/token",
        requiredScopes: ["openid"],
        authorizedUris: ["https://api.example.com/**"],
        delivery,
      },
    },
  });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
    homeSpaceId: ctx.defaultSpaceId,
  });
  await seedSpacePackage(ctx.defaultSpaceId, INTEGRATION);
  initSystemIntegrations([
    {
      id: INTEGRATION,
      clients: [{ id: SYSTEM_ID, auth_key: "google", client_id: "sys", client_secret: "sys" }],
    },
  ]);
});

afterEach(() => __resetSystemIntegrationsForTest());

describe("an administrator chooses the client of a connect", () => {
  it("connects through a non-default org client, pinning it, and keeps the default for everyone else", async () => {
    const orgDefault = await seedClient({
      wholeOrg: true,
      clientId: "org-default",
      isDefault: true,
    });
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other" });

    const chosen = await post("oauth2", authHeaders(ctx), { client_ref: orgOther });
    expect(chosen.status).toBe(200);
    expect((await stateRecord(chosen))?.integration?.clientRef).toBe(orgOther);

    const plain = await post("oauth2", authHeaders(ctx), {});
    expect((await stateRecord(plain))?.integration?.clientRef).toBe(orgDefault);
  });

  it("connects through a space client that is not the space's choice: the connection stays in the space", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const spaceClient = await seedClient({
      homeSpaceId: ctx.defaultSpaceId,
      clientId: "space-own",
    });
    const res = await post("oauth2", authHeaders(ctx), { client_ref: spaceClient });
    expect(res.status).toBe(200);
    const record = await stateRecord(res);
    expect(record?.integration?.clientRef).toBe(spaceClient);
    expect(record?.spaceId).toBe(ctx.defaultSpaceId);
  });

  it("re-stamps client_ref on a reconnect through the chosen client", async () => {
    const orgDefault = await seedClient({
      wholeOrg: true,
      clientId: "org-default",
      isDefault: true,
    });
    const spaceClient = await seedClient({
      homeSpaceId: ctx.defaultSpaceId,
      clientId: "space-own",
    });
    const row = await seedRow(ctx.defaultSpaceId, ctx.user.id, orgDefault);
    const res = await post("oauth2", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: spaceClient,
    });
    expect(res.status).toBe(200);
    expect((await stateRecord(res))?.integration).toMatchObject({
      connectionId: row.id,
      clientRef: spaceClient,
    });
  });

  it("reconnects a member's org-scoped row through a client reaching every space it is used in, and refuses a narrower one (409)", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other" });
    const spaceClient = await seedClient({
      homeSpaceId: ctx.defaultSpaceId,
      clientId: "space-own",
    });
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const row = await seedRow(null, ctx.user.id);
    await seedShares(row.id, [other.id]);
    const ok = await post("oauth2", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: orgOther,
    });
    expect(ok.status).toBe(200);
    expect((await stateRecord(ok))?.integration?.clientRef).toBe(orgOther);
    const refused = await post("oauth2", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: spaceClient,
    });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { code: string; space_ids: string[] };
    expect(body.code).toBe("client_reach_too_narrow");
    expect(body.space_ids).toEqual([other.id]);
    // The hosted door refuses it at the mint, not at the start of the flow.
    const minted = await post("session", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: spaceClient,
    });
    expect(minted.status).toBe(409);
    expect(((await minted.json()) as { code: string }).code).toBe("client_reach_too_narrow");
    const okSession = await post("session", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: orgOther,
    });
    expect(okSession.status).toBe(200);
  });

  it("lets a space client reconnect a member's org-scoped row used in its space alone", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const spaceClient = await seedClient({
      homeSpaceId: ctx.defaultSpaceId,
      clientId: "space-own",
    });
    const row = await seedRow(null, ctx.user.id);
    const res = await post("oauth2", authHeaders(ctx), {
      connection_id: row.id,
      client_ref: spaceClient,
    });
    expect(res.status).toBe(200);
    expect((await stateRecord(res))?.integration?.clientRef).toBe(spaceClient);
  });
});

describe("who may choose", () => {
  it("refuses a member without integrations:configure (403), on both doors", async () => {
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other", isDefault: true });
    const member = await memberHolding(ctx, ["integrations:connect"]);
    for (const door of ["oauth2", "session"] as const) {
      const res = await post(door, authHeaders(member), { client_ref: orgOther });
      expect([door, res.status]).toEqual([door, 403]);
      expect(((await res.json()) as { code: string }).code).toBe("oauth_client_choice_forbidden");
    }
    // Without client_ref the member connects through the default.
    const plain = await post("oauth2", authHeaders(member), {});
    expect((await stateRecord(plain))?.integration?.clientRef).toBe(orgOther);
  });

  it("refuses an API key (403)", async () => {
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other", isDefault: true });
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:connect"],
    });
    const headers = { Authorization: `Bearer ${key.rawKey}` };
    for (const door of ["oauth2", "session"] as const) {
      const res = await post(door, headers, { client_ref: orgOther });
      expect([door, res.status]).toEqual([door, 403]);
      expect(((await res.json()) as { code: string }).code).toBe("oauth_client_choice_forbidden");
    }
  });

  /**
   * The doors × credentials that reach a choice: each credential, with the right to manage the
   * space's clients or without it, on both connect doors. The rule is the caller's permission,
   * whatever the transport.
   */
  const CREDENTIALS: Record<
    string,
    { headers: () => Promise<Record<string, string>>; mayChoose: boolean }
  > = {
    "the chat's loopback bearer of a member without integrations:configure": {
      headers: async () => {
        const member = await memberHolding(ctx, ["integrations:connect"]);
        return {
          ...loopbackHeaders(member, ctx.orgId, {
            orgRole: "member",
            permissions: ["integrations:connect"],
            spaceIds: [ctx.defaultSpaceId],
          }),
          "X-Space-Id": ctx.defaultSpaceId,
        };
      },
      mayChoose: false,
    },
    "the chat's loopback bearer of an administrator": {
      headers: async () => ({
        ...loopbackHeaders(ctx, ctx.orgId, {
          orgRole: "owner",
          permissions: ["integrations:connect", "integrations:configure"],
          spaceIds: [ctx.defaultSpaceId],
        }),
        "X-Space-Id": ctx.defaultSpaceId,
      }),
      mayChoose: true,
    },
    "an MCP instance token of a member without integrations:configure": {
      headers: async () => {
        const member = await memberHolding(ctx, ["integrations:connect"]);
        return {
          ...(await mcpInstanceDispatchHeaders(app, member)),
          "X-Space-Id": ctx.defaultSpaceId,
        };
      },
      mayChoose: false,
    },
    "an MCP instance token of an administrator": {
      headers: async () => ({
        ...(await mcpInstanceDispatchHeaders(app, ctx)),
        "X-Space-Id": ctx.defaultSpaceId,
      }),
      mayChoose: true,
    },
  };

  for (const [credential, { headers, mayChoose }] of Object.entries(CREDENTIALS)) {
    it(`${mayChoose ? "honours" : "refuses (403)"} the choice of ${credential}, on both doors`, async () => {
      await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
      const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other" });
      const sent = await headers();
      for (const door of ["oauth2", "session"] as const) {
        const res = await post(door, sent, { client_ref: orgOther });
        if (!mayChoose) {
          expect([door, res.status]).toEqual([door, 403]);
          expect(((await res.json()) as { code: string }).code).toBe(
            "oauth_client_choice_forbidden",
          );
          continue;
        }
        expect([door, res.status]).toEqual([door, 200]);
        if (door === "oauth2") {
          expect((await stateRecord(res))?.integration?.clientRef).toBe(orgOther);
        } else {
          const { connect_url } = (await res.json()) as { connect_url: string };
          expect(connect_url).toContain("/connect/start");
        }
      }
    });
  }

  it("asks the space-level permission only, also when reconnecting an org-scoped row", async () => {
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other", isDefault: true });
    const configurer = await memberHolding(ctx, ["integrations:connect", "integrations:configure"]);
    const plain = await memberHolding(ctx, ["integrations:connect"]);
    const own = await seedRow(null, configurer.user.id);
    const ok = await post("oauth2", authHeaders(configurer), {
      connection_id: own.id,
      client_ref: orgOther,
    });
    expect(ok.status).toBe(200);
    expect((await stateRecord(ok))?.integration?.clientRef).toBe(orgOther);

    const mine = await seedRow(null, plain.user.id);
    const refused = await post("oauth2", authHeaders(plain), {
      connection_id: mine.id,
      client_ref: orgOther,
    });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe("oauth_client_choice_forbidden");
  });
});

describe("which client may be chosen", () => {
  it("refuses an unknown or foreign client (400 on client_ref)", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const res = await post("oauth2", authHeaders(ctx), { client_ref: crypto.randomUUID() });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("client_ref");
  });

  it("refuses another space's client on both doors (400 on client_ref)", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const foreign = await seedClient({ homeSpaceId: other.id, clientId: "other-space" });
    for (const door of ["oauth2", "session"] as const) {
      const res = await post(door, authHeaders(ctx), { client_ref: foreign });
      expect([door, res.status]).toEqual([door, 400]);
      expect(JSON.stringify(await res.json())).toContain("client_ref");
    }
  });

  it("without a choice, connects through the one client reaching the space and refuses with two (409)", async () => {
    await seedClient({ homeSpaceId: ctx.defaultSpaceId, clientId: "space-own" });
    const own = (await db.select().from(integrationOauthClients))[0]!.id;
    const single = await post("oauth2", authHeaders(ctx), {});
    expect(single.status).toBe(200);
    expect((await stateRecord(single))?.integration?.clientRef).toBe(own);
    await seedClient({ homeSpaceId: ctx.defaultSpaceId, clientId: "space-other" });
    const res = await post("oauth2", authHeaders(ctx), {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("oauth_client_default_missing");
    // An explicit choice of a client still connects through it.
    const chosen = await post("oauth2", authHeaders(ctx), { client_ref: own });
    expect(chosen.status).toBe(200);
    expect((await stateRecord(chosen))?.integration?.clientRef).toBe(own);
  });

  it("refuses an adopted platform client the deployment no longer provides (409)", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const gone = await seedClient({ wholeOrg: true, clientId: null, systemClientRef: "retired" });
    const res = await post("oauth2", authHeaders(ctx), { client_ref: gone });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("system_client_unavailable");
  });

  it("refuses client_ref on an auth whose client the platform registers (400)", async () => {
    await seedPackage({
      id: AUTOPROV,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: remoteIntegrationManifest({
        name: AUTOPROV,
        url: "https://mcp.example.com/mcp",
        auths: {
          google: {
            type: "oauth2",
            tokenEndpointAuthMethod: "none",
            requiredScopes: ["read"],
            codeChallengeMethodsSupported: ["S256"],
          },
        },
      }),
      homeSpaceId: ctx.defaultSpaceId,
    });
    await seedSpacePackage(ctx.defaultSpaceId, AUTOPROV);
    for (const door of ["oauth2", "session"] as const) {
      const res = await post(door, authHeaders(ctx), { client_ref: crypto.randomUUID() }, AUTOPROV);
      expect([door, res.status]).toEqual([door, 400]);
      expect(JSON.stringify(await res.json())).toContain("client_ref");
    }
  });
});

describe("the connect doors refuse in order: authentication, target, permission, validation", () => {
  const DOORS = ["oauth2", "session"] as const;

  it("refuses a member's client_ref on permission (403) before validating it", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const member = await memberHolding(ctx, ["integrations:connect"]);
    for (const door of DOORS) {
      const res = await post(door, authHeaders(member), { client_ref: crypto.randomUUID() });
      expect([door, res.status]).toEqual([door, 403]);
      expect(((await res.json()) as { code: string }).code).toBe("oauth_client_choice_forbidden");
    }
  });

  it("refuses a member's unreachable target (404) before the permission to choose", async () => {
    const orgDefault = await seedClient({
      wholeOrg: true,
      clientId: "org-default",
      isDefault: true,
    });
    const member = await memberHolding(ctx, ["integrations:connect"]);
    // Another person's own connection: out of the member's reach.
    const foreign = await seedRow(ctx.defaultSpaceId, ctx.user.id, orgDefault);
    for (const door of DOORS) {
      const res = await post(door, authHeaders(member), {
        connection_id: foreign.id,
        client_ref: orgDefault,
      });
      expect([door, res.status]).toEqual([door, 404]);
    }
  });

  it("refuses an administrator's bad target (404) before a bad client", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    for (const door of DOORS) {
      const res = await post(door, authHeaders(ctx), {
        connection_id: crypto.randomUUID(),
        client_ref: crypto.randomUUID(),
      });
      expect([door, res.status]).toEqual([door, 404]);
    }
  });

  it("refuses an unauthenticated caller (401) before anything else", async () => {
    for (const door of DOORS) {
      const res = await post(
        door,
        {},
        {
          connection_id: crypto.randomUUID(),
          client_ref: crypto.randomUUID(),
        },
      );
      expect([door, res.status]).toEqual([door, 401]);
    }
  });
});

describe("the hosted session carries the choice", () => {
  it("replays client_ref from the signed token at /connect/start", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other" });
    const minted = await post("session", authHeaders(ctx), { client_ref: orgOther });
    expect(minted.status).toBe(200);
    const { connect_url } = (await minted.json()) as { connect_url: string };
    const url = new URL(connect_url);
    const start = await app.request(`${url.pathname}${url.search}`);
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    expect((await oauthStateStore.get(state))?.integration?.clientRef).toBe(orgOther);
  });

  it("refuses at /connect/start (400) a chosen client deleted since the mint", async () => {
    await seedClient({ wholeOrg: true, clientId: "org-default", isDefault: true });
    const orgOther = await seedClient({ wholeOrg: true, clientId: "org-other" });
    const minted = await post("session", authHeaders(ctx), { client_ref: orgOther });
    expect(minted.status).toBe(200);
    const { connect_url } = (await minted.json()) as { connect_url: string };
    await db.delete(integrationOauthClients).where(eq(integrationOauthClients.id, orgOther));
    const url = new URL(connect_url);
    const start = await app.request(`${url.pathname}${url.search}`);
    // Never the default in its stead: the refusal, with no redirect.
    expect(start.status).toBe(400);
    expect(start.headers.get("location")).toBeNull();
  });
});
