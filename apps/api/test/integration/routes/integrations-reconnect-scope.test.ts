// SPDX-License-Identifier: Apache-2.0

/**
 * Reconnecting a connection keeps its scope (#1870): a delegated credential (API key, third-party
 * token) creates and renews only rows scoped to its space, never one serving the whole org; and a
 * member's org-scoped row reconnects through a client that reaches every space the row is used in
 * (409 `client_reach_too_narrow` otherwise), the client bounding where the row then serves.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { Hono } from "hono";
import type { AppstrateModule, AuthResolution } from "@appstrate/core/module";
import type { AppEnv } from "../../../src/types/index.ts";
import { eq } from "drizzle-orm";
import {
  integrationConnections,
  integrationOauthClients,
  orgIntegrationDefaults,
  orgIntegrationPins,
  packages,
} from "@appstrate/db/schema";
import type {
  IntegrationAuthStatus,
  IntegrationConnection,
  MeConnectionSourceGroup,
} from "@appstrate/shared-types";
import { PLACEHOLDER_ACCOUNT_ID } from "@appstrate/core/integration";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { seedShares } from "../../helpers/connection-shares.ts";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  type TestContext,
  memberContext,
} from "../../helpers/auth.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  seedApiKey,
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpacePackage,
  WHOLE_ORG_ACCESS,
} from "../../helpers/seed.ts";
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
import { saveIntegrationConnection } from "../../../src/services/integration-connections.ts";

const INTEGRATION = "@myorg/probe";
const SYSTEM_ID = "probe-system";

const manifest = localIntegrationManifest({
  name: INTEGRATION,
  version: "0.1.0",
  auths: {
    api: {
      type: "api_key",
      credentialFields: ["api_key", "email"],
      authorizedUris: ["https://api.example.com/**"],
      delivery: httpHeaderDelivery({ name: "Authorization", prefix: "Bearer ", field: "api_key" }),
    },
    google: {
      type: "oauth2",
      authorizationEndpoint: "https://accounts.example.com/authorize",
      tokenEndpoint: "https://accounts.example.com/token",
      requiredScopes: ["openid"],
      newConnectionParams: { prompt: "select_account" },
      authorizedUris: ["https://api.example.com/**"],
      delivery: httpHeaderDelivery({
        name: "Authorization",
        prefix: "Bearer ",
        field: "access_token",
      }),
    },
  },
});

let ctx: TestContext;
/** The whole-org row adopting the platform client `SYSTEM_ID` (no credential on it), once seeded. */
let orgAdoptionId = "";

/** Adopt the platform client for the whole org: what connection rows through it pin as `client_ref`. */
async function seedOrgAdoption(): Promise<string> {
  orgAdoptionId = await seedOAuthClient({
    orgId: ctx.orgId,
    access: WHOLE_ORG_ACCESS,
    integrationId: INTEGRATION,
    authKey: "google",
    systemClientRef: SYSTEM_ID,
    isDefault: true,
  });
  return orgAdoptionId;
}

/** An org-bound delegate pinning no space (a third-party token): it acts in the `X-Space-Id` space. */
const unpinnedDelegate: AppstrateModule = {
  manifest: { id: "unpinned-delegate", name: "Unpinned Delegate", version: "1.0.0" },
  async init() {},
  authStrategies() {
    return [
      {
        id: "unpinned-delegate",
        async authenticate({ headers }) {
          const orgId = headers.get("x-test-delegate-org");
          if (!orgId) return null;
          return {
            user: ctx.user,
            orgId,
            orgRole: "admin",
            authMethod: "test-unpinned-delegate",
            principalKind: "delegate",
            permissions: ["integrations:connect"],
          } satisfies AuthResolution;
        },
      },
    ];
  },
};

/** Its own app: a strategy is contributed by a module, and the default app loads none. */
const delegateApp = getTestApp({ modules: [unpinnedDelegate] });
// Built last: `getTestApp` registers the permission providers of the modules it is given.
const app = getTestApp();

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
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
      clients: [
        { id: SYSTEM_ID, auth_key: "google", client_id: "sys-client", client_secret: "sys" },
      ],
    },
  ]);
});

afterEach(() => __resetSystemIntegrationsForTest());

async function seedRow(
  authKey: string,
  spaceId: string | null,
  clientRef?: string,
  userId = ctx.user.id,
) {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey,
      accountId: "member@example.test",
      orgId: ctx.orgId,
      spaceId,
      originSpaceId: spaceId === null ? ctx.defaultSpaceId : null,
      userId,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "old" } }),
      clientRef: clientRef ?? null,
      label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
    })
    .returning();
  return row!;
}

async function scopeOf(id: string) {
  const [row] = await db
    .select({
      spaceId: integrationConnections.spaceId,
      originSpaceId: integrationConnections.originSpaceId,
    })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, id));
  return row;
}

async function ciphertextOf(id: string): Promise<string | undefined> {
  const [row] = await db
    .select({ secret: integrationConnections.credentialsEncrypted })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, id));
  return row?.secret;
}

function post(
  path: string,
  headers: Record<string, string>,
  body: unknown,
  through: Hono<AppEnv> = app,
) {
  return through.request(`/api/integrations/${INTEGRATION}/auths/${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("a delegated credential reconnects rows scoped to its space only", () => {
  let bearer: Record<string, string>;

  beforeEach(async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:connect"],
    });
    bearer = { Authorization: `Bearer ${key.rawKey}` };
    await seedOrgAdoption();
  });

  const reconnect = (connectionId: string, headers: Record<string, string>) =>
    post("api/connect/fields", headers, {
      credentials: { api_key: "new", email: "member@example.test" },
      connection_id: connectionId,
    });

  // A reconnect targets a row of the door's own auth.
  const doors = [
    {
      path: "api/connect/fields",
      authKey: "api",
      body: { credentials: { api_key: "new", email: "member@example.test" } },
    },
    { path: "api/connect/session", authKey: "api", body: {} },
    { path: "google/connect/oauth2", authKey: "google", body: {} },
  ] as const;
  const seedDoorRow = (door: (typeof doors)[number], spaceId: string | null) =>
    seedRow(door.authKey, spaceId, door.authKey === "google" ? orgAdoptionId : undefined);

  /** The fields door writes the new secret; the other two mint a URL and write nothing yet. */
  const expectRenewal = async (
    door: (typeof doors)[number],
    row: { id: string; credentialsEncrypted: string },
  ) =>
    expect([door.path, (await ciphertextOf(row.id)) !== row.credentialsEncrypted]).toEqual([
      door.path,
      door.path === "api/connect/fields",
    ]);

  const delegates: Record<
    string,
    () => { headers: Record<string, string>; through: Hono<AppEnv> }
  > = {
    "an API key, pinned to its space": () => ({ headers: bearer, through: app }),
    "a third-party token pinning no space": () => ({
      headers: { "x-test-delegate-org": ctx.orgId, "X-Space-Id": ctx.defaultSpaceId },
      through: delegateApp,
    }),
  };

  for (const [name, credential] of Object.entries(delegates)) {
    it(`refuses ${name} an org-scoped row at every reconnect door (403), and renews its space's row`, async () => {
      const { headers, through } = credential();
      for (const door of doors) {
        const orgRow = await seedDoorRow(door, null);
        const refused = await post(
          door.path,
          headers,
          { ...door.body, connection_id: orgRow.id },
          through,
        );
        expect([door.path, refused.status]).toEqual([door.path, 403]);
        expect(((await refused.json()) as { detail: string }).detail).toContain(
          "A credential bound to spaces cannot reconnect a connection serving the whole organization",
        );
        expect(await ciphertextOf(orgRow.id)).toBe(orgRow.credentialsEncrypted);

        const spaceRow = await seedDoorRow(door, ctx.defaultSpaceId);
        const renewed = await post(
          door.path,
          headers,
          { ...door.body, connection_id: spaceRow.id },
          through,
        );
        expect([door.path, renewed.status]).toEqual([door.path, 200]);
        await expectRenewal(door, spaceRow);
      }
    });
  }

  it("lets the owner's session reconnect an org-scoped row at every door", async () => {
    for (const door of doors) {
      const orgRow = await seedDoorRow(door, null);
      const res = await post(door.path, authHeaders(ctx), {
        ...door.body,
        connection_id: orgRow.id,
      });
      expect([door.path, res.status]).toEqual([door.path, 200]);
      await expectRenewal(door, orgRow);
    }
  });

  it("lists, for an own org-scoped row, the share it may make: its own space only", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read", "integrations:connect"],
    });
    const orgRow = await seedRow("api", null);
    const res = await app.request(`/api/integrations/${INTEGRATION}/connections`, {
      headers: { Authorization: `Bearer ${key.rawKey}` },
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: {
        id: string;
        allowed_actions: string[];
        shareable_spaces?: { id: string; name: string }[];
      }[];
    };
    const row = data.find((entry) => entry.id === orgRow.id)!;
    expect(row.allowed_actions).toContain("share");
    expect(row.shareable_spaces?.map((space) => space.id)).toEqual([ctx.defaultSpaceId]);
  });

  it("renews a row scoped to its space", async () => {
    const spaceRow = await seedRow("api", ctx.defaultSpaceId);
    expect((await reconnect(spaceRow.id, bearer)).status).toBe(200);
    expect(await ciphertextOf(spaceRow.id)).not.toBe(spaceRow.credentialsEncrypted);
  });

  it("creates a row scoped to its space, where the owner's session creates one for the org", async () => {
    const create = (headers: Record<string, string>) =>
      post("api/connect/fields", headers, { credentials: { api_key: "k" } });

    const byKey = await create(bearer);
    expect(byKey.status).toBe(200);
    const keyRow = (await byKey.json()) as { id: string; scope: string };
    expect(keyRow.scope).toBe("space");
    expect(await scopeOf(keyRow.id)).toEqual({ spaceId: ctx.defaultSpaceId, originSpaceId: null });

    const bySession = await create(authHeaders(ctx));
    expect(bySession.status).toBe(200);
    expect(((await bySession.json()) as { scope: string }).scope).toBe("org");
  });

  it("renews a space row through a whole-org adoption without widening it, for a delegated credential or the owner's session", async () => {
    const spaceRow = await seedRow("google", ctx.defaultSpaceId, orgAdoptionId);
    const renew = (delegated: boolean) =>
      saveIntegrationConnection(
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        {
          packageId: INTEGRATION,
          authKey: "google",
          accountId: "member@example.test",
          credentials: { access_token: "new" },
          actor: { type: "user", id: ctx.user.id },
          connectionId: spaceRow.id,
          clientRef: orgAdoptionId,
          ...(delegated ? { delegated: true } : {}),
        },
      );

    expect((await renew(true)).scope).toBe("space");
    expect(await scopeOf(spaceRow.id)).toEqual({
      spaceId: ctx.defaultSpaceId,
      originSpaceId: null,
    });
    // No renewal widens a row: the owner's session keeps it scoped to its space too.
    expect((await renew(false)).scope).toBe("space");
    expect(await scopeOf(spaceRow.id)).toEqual({
      spaceId: ctx.defaultSpaceId,
      originSpaceId: null,
    });
  });

  it("carries the restriction through the OAuth state to the write", async () => {
    const spaceRow = await seedRow("google", ctx.defaultSpaceId, orgAdoptionId);
    const res = await post("google/connect/oauth2", bearer, { connection_id: spaceRow.id });
    expect(res.status).toBe(200);
    const { state } = (await res.json()) as { state: string };
    const record = await oauthStateStore.get(state);
    expect(record?.integration).toMatchObject({ connectionId: spaceRow.id, delegated: true });

    // The row serves the whole org by the time the callback writes.
    await db
      .update(integrationConnections)
      .set({ spaceId: null, originSpaceId: ctx.defaultSpaceId })
      .where(eq(integrationConnections.id, spaceRow.id));
    await expect(
      saveIntegrationConnection(
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        {
          packageId: INTEGRATION,
          authKey: "google",
          accountId: "member@example.test",
          credentials: { access_token: "new" },
          actor: { type: "user", id: ctx.user.id },
          connectionId: spaceRow.id,
          clientRef: orgAdoptionId,
          delegated: true,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await ciphertextOf(spaceRow.id)).toBe(spaceRow.credentialsEncrypted);
  });
});

describe("an org-scoped row reconnects through an org client", () => {
  async function expectListedRenewals(...ids: string[]) {
    const headers = authHeaders(ctx);
    const [me, list, detail] = await Promise.all([
      app.request("/api/me/connections", { headers }),
      app.request(`/api/integrations/${INTEGRATION}/connections`, { headers }),
      app.request(`/api/integrations/${INTEGRATION}`, { headers }),
    ]);
    expect([me.status, list.status, detail.status]).toEqual([200, 200, 200]);
    const groups = ((await me.json()) as { data: MeConnectionSourceGroup[] }).data;
    const connections = ((await list.json()) as { data: IntegrationConnection[] }).data;
    const detailRows = ((await detail.json()) as { auths: IntegrationAuthStatus[] }).auths.flatMap(
      (a) => a.connections,
    );
    const expected = ids.toSorted();
    for (const rows of [connections, detailRows]) {
      expect(
        rows
          .filter((r) => r.allowed_actions?.includes("reconnect"))
          .map((r) => r.id)
          .sort(),
      ).toEqual(expected);
      for (const row of rows) {
        expect(row.reconnect_blocked_by).toBe(ids.includes(row.id) ? null : "this_space");
      }
    }
    const accountRows = groups.flatMap((g) => g.connections);
    expect(
      accountRows
        .filter((r) => r.allowed_actions.includes("reconnect"))
        .map((r) => r.connection_id)
        .sort(),
    ).toEqual(expected);
    for (const row of accountRows) {
      const renewable = ids.includes(row.connection_id);
      expect(row.reconnect_space_id).toBe(renewable ? ctx.defaultSpaceId : null);
      expect(row.reconnect_blocked_by).toBe(renewable ? null : "no_space");
    }
  }

  /** A client reaching its integration's home (the default space) alone, which that space chooses. */
  function seedSpaceDefaultClient(): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "google",
      clientId: "space-client",
      isDefault: true,
    });
  }

  /** Begin the reconnect from the origin space and persist what its callback would. */
  async function kickoffReconnect(connectionId: string, clientRef?: string) {
    return post("google/connect/oauth2", authHeaders(ctx), {
      connection_id: connectionId,
      ...(clientRef ? { client_ref: clientRef } : {}),
    });
  }

  async function reconnectFromOrigin(connectionId: string, clientRef?: string) {
    const res = await kickoffReconnect(connectionId, clientRef);
    expect(res.status).toBe(200);
    const { state } = (await res.json()) as { state: string };
    return persistReconnect(
      connectionId,
      (await oauthStateStore.get(state))!.integration!.clientRef,
    );
  }

  /** What the reconnect's callback writes, through the client `clientRef`. */
  function persistReconnect(connectionId: string, clientRef: string | null | undefined) {
    return saveIntegrationConnection(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      {
        packageId: INTEGRATION,
        authKey: "google",
        accountId: "member@example.test",
        credentials: { access_token: "new" },
        actor: { type: "user", id: ctx.user.id },
        connectionId,
        clientRef,
      },
    );
  }

  async function clientRefOf(id: string) {
    const [row] = await db
      .select({ clientRef: integrationConnections.clientRef })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    return row?.clientRef;
  }

  it("reconnects through the origin space's own default client and stays org-scoped, the client now bounding the row", async () => {
    const adoptionId = await seedOrgAdoption();
    const orgRow = await seedRow("google", null, adoptionId);
    const spaceClient = await seedSpaceDefaultClient();
    await expectListedRenewals(orgRow.id);
    const summary = await reconnectFromOrigin(orgRow.id);
    expect(summary.scope).toBe("org");
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, orgRow.id));
    expect(row).toMatchObject({ spaceId: null, clientRef: spaceClient });
  });

  it("keeps the whole-org client of the row when the owner picks it with client_ref", async () => {
    const adoptionId = await seedOrgAdoption();
    const orgRow = await seedRow("google", null, adoptionId);
    await seedSpaceDefaultClient();
    const summary = await reconnectFromOrigin(orgRow.id, adoptionId);
    expect(summary.scope).toBe("org");
    const [row] = await db
      .select({
        spaceId: integrationConnections.spaceId,
        clientRef: integrationConnections.clientRef,
      })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, orgRow.id));
    expect(row).toEqual({ spaceId: null, clientRef: adoptionId });
  });

  it("answers 409 client_reach_too_narrow naming the spaces a client does not reach, before consent", async () => {
    const adoptionId = await seedOrgAdoption();
    const other = await seedSpace({ orgId: ctx.orgId, name: "Autre", visibility: "private" });
    const orgRow = await seedRow("google", null, adoptionId);
    await seedShares(orgRow.id, [other.id]);
    const spaceClient = await seedSpaceDefaultClient();
    const res = await kickoffReconnect(orgRow.id, spaceClient);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; space_ids: string[] };
    expect(body.code).toBe("client_reach_too_narrow");
    expect(body.space_ids).toEqual([other.id]);
    // The whole-org client reaches every space the row is used in.
    expect((await kickoffReconnect(orgRow.id, adoptionId)).status).toBe(200);
  });

  it("keeps the row's current client when no client is chosen and the space's default does not reach where the row is used", async () => {
    const adoptionId = await seedOrgAdoption();
    const other = await seedSpace({ orgId: ctx.orgId, name: "Autre", visibility: "private" });
    const orgRow = await seedRow("google", null, adoptionId);
    await seedShares(orgRow.id, [other.id]);
    await seedSpaceDefaultClient();
    await reconnectFromOrigin(orgRow.id);
    expect(await clientRefOf(orgRow.id)).toBe(adoptionId);
  });

  it("reaches a row used in a space only through a client that reaches it, whether the client is chosen or owner-picked", async () => {
    const adoptionId = await seedOrgAdoption();
    const other = await seedSpace({ orgId: ctx.orgId, name: "Autre", visibility: "private" });
    const orgRow = await seedRow("google", null, adoptionId);
    await seedShares(orgRow.id, [other.id]);
    const widened = await seedOAuthClient({
      orgId: ctx.orgId,
      access: { spaceIds: [other.id] },
      integrationId: INTEGRATION,
      authKey: "google",
      clientId: "wider-client",
    });
    expect((await kickoffReconnect(orgRow.id, widened)).status).toBe(200);
  });

  it("lists an OAuth renewal only with a selectable client reaching the space", async () => {
    // The env still declares a platform client: with no adopting row it is no client at all.
    const orgRow = await seedRow("google", null);
    const spaceRow = await seedRow("google", ctx.defaultSpaceId);
    // An old machine registration from before the auth became classic is not selectable.
    await seedOAuthClient({
      orgId: ctx.orgId,
      access: WHOLE_ORG_ACCESS,
      integrationId: INTEGRATION,
      authKey: "google",
      clientId: "former-dcr",
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      issuer: "https://accounts.example.com",
      autoProvisioned: true,
    });
    await expectListedRenewals();
    await seedSpaceDefaultClient();
    await expectListedRenewals(orgRow.id, spaceRow.id);
  });

  it("tells the owner alone that a row's account is not identified, on both lists of the space", async () => {
    const row = await seedRow("api", null);
    await seedShares(row.id, [ctx.defaultSpaceId]);
    await db
      .update(integrationConnections)
      .set({ accountId: PLACEHOLDER_ACCOUNT_ID })
      .where(eq(integrationConnections.id, row.id));
    const listedTo = async (reader: TestContext) => {
      const headers = authHeaders(reader);
      const [list, detail] = await Promise.all([
        app.request(`/api/integrations/${INTEGRATION}/connections`, { headers }),
        app.request(`/api/integrations/${INTEGRATION}`, { headers }),
      ]);
      const { data } = (await list.json()) as { data: IntegrationConnection[] };
      const { auths } = (await detail.json()) as { auths: IntegrationAuthStatus[] };
      return [data, auths.flatMap((a) => a.connections)].map((rows) =>
        rows.find((r) => r.id === row.id)!,
      );
    };
    for (const own of await listedTo(ctx)) {
      expect(own.allowed_actions).not.toContain("reconnect");
      expect(own.reconnect_blocked_by).toBe("unidentified_account");
    }
    for (const another of await listedTo(await memberContext(ctx, "member", "runner"))) {
      expect(another).not.toHaveProperty("reconnect_blocked_by");
    }
  });

  /** The rows `member` may renew, on the space's list and on its account. */
  async function renewalsOf(member: TestContext) {
    const headers = authHeaders(member);
    const [list, me] = await Promise.all([
      app.request(`/api/integrations/${INTEGRATION}/connections`, { headers }),
      app.request("/api/me/connections", { headers }),
    ]);
    const rows = ((await list.json()) as { data: IntegrationConnection[] }).data;
    const groups = ((await me.json()) as { data: MeConnectionSourceGroup[] }).data;
    return {
      space: rows.filter((r) => r.allowed_actions?.includes("reconnect")).map((r) => r.id),
      account: groups
        .flatMap((g) => g.connections)
        .filter((r) => r.allowed_actions.includes("reconnect"))
        .map((r) => r.connection_id),
    };
  }

  it("lists an OAuth renewal where two manual clients reach the space and none is its default only to a caller who names the client", async () => {
    const orgRow = await seedRow("google", null);
    const clients = [];
    for (const clientId of ["first-client", "second-client"]) {
      clients.push(
        await seedOAuthClient({
          orgId: ctx.orgId,
          integrationId: INTEGRATION,
          authKey: "google",
          clientId,
        }),
      );
    }
    const connector = await memberHolding(ctx, ["integrations:read", "integrations:connect"]);
    const theirs = await seedRow("google", ctx.defaultSpaceId, undefined, connector.user.id);
    // The space's list lets an administrator name the client; the account names none.
    expect(await renewalsOf(ctx)).toEqual({ space: [orgRow.id], account: [] });
    expect(await renewalsOf(connector)).toEqual({ space: [], account: [] });
    expect((await kickoffReconnect(orgRow.id)).status).toBe(409);
    expect((await kickoffReconnect(orgRow.id, clients[1])).status).toBe(200);

    const chose = await app.request(
      `/api/integrations/${INTEGRATION}/auths/google/default-client`,
      {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_ref: clients[0] }),
      },
    );
    expect(chose.status).toBe(200);
    expect(await renewalsOf(ctx)).toEqual({ space: [orgRow.id], account: [orgRow.id] });
    expect(await renewalsOf(connector)).toEqual({ space: [theirs.id], account: [theirs.id] });
  });

  it("offers a remote public OAuth renewal before any client is provisioned", async () => {
    __resetSystemIntegrationsForTest();
    const manifest = remoteIntegrationManifest({
      name: INTEGRATION,
      auths: {
        google: {
          type: "oauth2",
          issuer: "https://accounts.example.com",
          tokenEndpointAuthMethod: "none",
        },
      },
    });
    await db.update(packages).set({ draftManifest: manifest }).where(eq(packages.id, INTEGRATION));
    const row = await seedRow("google", null);
    await expectListedRenewals(row.id);
  });

  it("re-pins a row naming a bare platform id to the client the reconnect resolves", async () => {
    // The pin names no client row (a platform id): no client bounds the row, the reconnect re-pins it.
    const adoptionId = await seedOrgAdoption();
    const legacy = await seedRow("google", null, SYSTEM_ID);
    expect((await reconnectFromOrigin(legacy.id)).scope).toBe("org");
    const [row] = await db
      .select({ clientRef: integrationConnections.clientRef })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, legacy.id));
    expect(row?.clientRef).toBe(adoptionId);
  });

  it("answers 400 invalid_request for a client_ref naming no client of the org", async () => {
    await seedOrgAdoption();
    const orgRow = await seedRow("google", null);
    const res = await kickoffReconnect(orgRow.id, crypto.randomUUID());
    expect(res.status).toBe(400);
  });

  describe("a row the organization's pin or default names", () => {
    /** A row shared with every team space through the whole-org client, named at `level` (or not). */
    async function orgLevelRow(level: "pin" | "default" | null) {
      const adoptionId = await seedOrgAdoption();
      const row = await seedRow("google", null, adoptionId);
      await db
        .update(integrationConnections)
        .set({ allTeamSpaces: true })
        .where(eq(integrationConnections.id, row.id));
      if (level === "pin") {
        const agent = "@myorg/agent";
        await seedPackage({ id: agent, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
        await db.insert(orgIntegrationPins).values({
          orgId: ctx.orgId,
          packageId: agent,
          integrationId: INTEGRATION,
          connectionIds: [row.id],
        });
      } else if (level === "default") {
        await db
          .insert(orgIntegrationDefaults)
          .values({ orgId: ctx.orgId, integrationId: INTEGRATION, connectionIds: [row.id] });
      }
      return { id: row.id, adoptionId };
    }

    for (const level of ["pin", "default"] as const) {
      it(`refuses a client off the team axis, before consent and at the write, while the ${level} names it`, async () => {
        const row = await orgLevelRow(level);
        // Reaches every current team space (the home is the only one), none created later.
        const spaceClient = await seedSpaceDefaultClient();

        const refused = await expectProblem(await kickoffReconnect(row.id, spaceClient), 409, {
          code: "client_reach_too_narrow",
        });
        expect(refused).toMatchObject({ space_ids: [] });
        await expect(persistReconnect(row.id, spaceClient)).rejects.toMatchObject({
          status: 409,
          code: "client_reach_too_narrow",
        });
        expect(await clientRefOf(row.id)).toBe(row.adoptionId);
      });
    }

    it("keeps the row's current client when no client is chosen and the space's default is off the team axis", async () => {
      const row = await orgLevelRow("pin");
      await seedSpaceDefaultClient();
      await reconnectFromOrigin(row.id);
      expect(await clientRefOf(row.id)).toBe(row.adoptionId);
    });

    it("keeps the row's current client when no client is chosen and the space has no default", async () => {
      const row = await orgLevelRow(null);
      await db
        .update(integrationOauthClients)
        .set({ isDefault: false })
        .where(eq(integrationOauthClients.id, row.adoptionId));
      await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: "google",
        clientId: "second-client",
      });
      await reconnectFromOrigin(row.id);
      expect(await clientRefOf(row.id)).toBe(row.adoptionId);
    });

    it("answers the default's refusal when the row's current client would be refused too", async () => {
      const row = await orgLevelRow("pin");
      // Off the team axis too: a state the access doors refuse to reach.
      await db
        .update(integrationOauthClients)
        .set({ allTeamSpaces: false, isDefault: false })
        .where(eq(integrationOauthClients.id, row.adoptionId));
      const spaceClient = await seedSpaceDefaultClient();
      const problem = await expectProblem(await kickoffReconnect(row.id), 409, {
        code: "client_reach_too_narrow",
      });
      expect(problem.detail).toContain(spaceClient);
    });

    it("lists for the reconnect only the clients it accepts: off the team axis only when nothing at the organization level names the row", async () => {
      const refsFor = async (connectionId: string) => {
        const res = await app.request(
          `/api/integrations/${INTEGRATION}/auths/google/clients?connection_id=${connectionId}`,
          { headers: authHeaders(ctx) },
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: { client_ref: string }[] }).data
          .map((c) => c.client_ref)
          .sort();
      };
      const pinned = await orgLevelRow("pin");
      const free = (await seedRow("google", null, pinned.adoptionId)).id;
      await db
        .update(integrationConnections)
        .set({ allTeamSpaces: true })
        .where(eq(integrationConnections.id, free));
      const spaceClient = await seedSpaceDefaultClient();

      expect(await refsFor(pinned.id)).toEqual([pinned.adoptionId]);
      expect(await refsFor(free)).toEqual([pinned.adoptionId, spaceClient].sort());
    });

    it("accepts a client on the team axis", async () => {
      const row = await orgLevelRow("pin");
      const teamClient = await seedOAuthClient({
        orgId: ctx.orgId,
        access: WHOLE_ORG_ACCESS,
        integrationId: INTEGRATION,
        authKey: "google",
        clientId: "team-client",
      });
      await reconnectFromOrigin(row.id, teamClient);
      expect(await clientRefOf(row.id)).toBe(teamClient);
    });

    it("accepts a client off the team axis while nothing at the organization level names it", async () => {
      const row = await orgLevelRow(null);
      const spaceClient = await seedSpaceDefaultClient();
      await reconnectFromOrigin(row.id, spaceClient);
      expect(await clientRefOf(row.id)).toBe(spaceClient);
    });
  });
});

describe("a chat bearer creates a connection as wide as its conversation", () => {
  const bearer = (restricted: boolean) =>
    messageHeaders(ctx, ctx.orgId, {
      permissions: [
        "chat:read",
        "chat:write",
        "mcp:read",
        "integrations:connect",
        "integrations:read",
      ],
      spaceIds: [ctx.defaultSpaceId],
      restricted,
    });

  const create = async (restricted: boolean) => {
    const res = await post(
      "api/connect/fields",
      { ...bearer(restricted), "X-Space-Id": ctx.defaultSpaceId },
      { credentials: { api_key: "k" } },
    );
    expect(res.status).toBe(200);
    const [row] = await db.select().from(integrationConnections);
    return row!;
  };

  it("an unlimited conversation writes an organization connection", async () => {
    expect((await create(false)).spaceId).toBeNull();
  });

  it("a limited conversation writes a connection of its space", async () => {
    expect((await create(true)).spaceId).toBe(ctx.defaultSpaceId);
  });
});

describe("a manifest's new-connection params follow the connection, not the caller (#2559)", () => {
  const promptOf = async (body: Record<string, unknown>) => {
    const res = await post("google/connect/oauth2", authHeaders(ctx), body);
    expect(res.status).toBe(200);
    const { auth_url } = (await res.json()) as { auth_url: string };
    return new URL(auth_url).searchParams.get("prompt");
  };

  it("sends the declared account picker on a new connection and not on a reconnect", async () => {
    const clientRef = await seedOrgAdoption();
    expect(await promptOf({})).toBe("select_account");
    const row = await seedRow("google", null, clientRef);
    expect(await promptOf({ connection_id: row.id })).toBeNull();
  });

  it("refuses an unknown field at both kickoff doors", async () => {
    await seedOrgAdoption();
    for (const door of ["google/connect/oauth2", "google/connect/session"]) {
      const res = await post(door, authHeaders(ctx), { nope: true });
      expect(res.status).toBe(400);
    }
  });
});
