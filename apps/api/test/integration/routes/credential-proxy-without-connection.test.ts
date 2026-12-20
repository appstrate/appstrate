// SPDX-License-Identifier: Apache-2.0
/**
 * A remote server (a fake one on loopback, reached through the operator's
 * `EGRESS_ALLOW_INTERNAL_HOSTS` opt-in) reached without a credential, outside a run, when nothing
 * is in reach: an integration whose connection is optional (`_meta["dev.appstrate/connection"]`)
 * is listed, called and synchronized so; any integration's server read (its listing, its
 * identity) is too, the shared listing judging the catalog of a caller none of whose connections
 * listed the server. Every other selection outcome answers as for any integration, before any
 * exchange.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections, spaceIntegrationDefaults, spaces } from "@appstrate/db/schema";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import { CONNECTION_META_KEY, type IntegrationManifest } from "@appstrate/core/integration";
import { toolSnapshotConnectionIds } from "../../../src/services/integration-connections.ts";
import { recordToolSnapshot } from "../../../src/services/integration-tool-snapshots.ts";
import { drainJournal, journaledCalls } from "../../helpers/connection-calls.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedApiKey } from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { flushRedis } from "../../helpers/redis.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import {
  bearerApiKeyAuth,
  bearerOauthAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";

const ID = "@acme/browse";
const TOKEN = "tok-browse";
const OFFERS = { "X-Appstrate-Connect-Offers": "1" };

let open: FakeMcpServer;
/** Accepts {@link TOKEN}, answers 401 to anything else: no call without a credential passes. */
let gated: FakeMcpServer;
/** As {@link gated}, refusing with a 403 `insufficient_scope` that names the scope it asks for. */
let scoped: FakeMcpServer;
/** As {@link gated}, refusing with a bare 403: a refusal, not a request for a credential. */
let forbidden: FakeMcpServer;
/** As {@link scoped}, asking a catalogued scope and one outside the auth's `scope_catalog`. */
let uncatalogued: FakeMcpServer;
let restoreEgress: () => void;

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
  const tools = [
    { name: "read", description: "Reads a page." },
    { name: "operate", description: "Operates the browser." },
  ];
  open = startFakeMcpServer({ tools });
  gated = startFakeMcpServer({ tools, bearer: TOKEN });
  scoped = startFakeMcpServer({
    tools,
    bearer: TOKEN,
    rejectStatus: 403,
    challenge: 'Bearer error="insufficient_scope", scope="browsers:operate"',
  });
  forbidden = startFakeMcpServer({ tools, bearer: TOKEN, rejectStatus: 403 });
  uncatalogued = startFakeMcpServer({
    tools,
    bearer: TOKEN,
    rejectStatus: 403,
    challenge: 'Bearer error="insufficient_scope", scope="admin:all"',
  });
});

afterAll(() => {
  open.stop();
  gated.stop();
  scoped.stop();
  forbidden.stop();
  uncatalogued.stop();
  restoreEgress();
});

/**
 * Declares an `oauth` auth; `operate` requires the `browsers:operate` scope on it. `optional`
 * false: the same integration without the flag, its auth not required (as `@appstrate/github-mcp`).
 */
const browse = (server: FakeMcpServer, optional = true): IntegrationManifest =>
  ({
    ...remoteIntegrationManifest({
      name: ID,
      displayName: "Browse",
      url: server.url,
      tools_policy: {
        read: {},
        operate: { required_scopes: { oauth: ["browsers:operate"] } },
      },
    }),
    auths: {
      oauth: {
        ...bearerOauthAuth([`${server.origin}/**`]),
        scope_catalog: [{ value: "browsers:operate", label: "Operate" }],
        _meta: { "dev.appstrate/auth": { required: false } },
      },
    },
    ...(optional ? { _meta: { [CONNECTION_META_KEY]: { requirement: "optional" } } } : {}),
  }) as unknown as IntegrationManifest;

interface Problem {
  status: number;
  code: string;
  detail: string;
  upstream_status?: number;
  errors?: Record<string, unknown>[];
}

describe("an integration whose connection is optional, outside a run", () => {
  let ctx: TestContext;
  let apiKey: string;

  const seedKey = async (scopes = ["credential-proxy:call-own"]) =>
    (
      await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes,
      })
    ).rawKey;

  const headers = (key: string, extra: Record<string, string> = {}) => ({
    ...extra,
    Authorization: `Bearer ${key}`,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": ctx.defaultSpaceId,
  });

  const list = async (
    query: Record<string, string> = {},
    key = apiKey,
    extra: Record<string, string> = {},
  ) => {
    const res = await getTestApp().request(
      `/api/credential-proxy/tools?${new URLSearchParams(query).toString()}`,
      { headers: headers(key, extra) },
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        tools: { name: string; kind: string; remote_name?: string; connection_ids: string[] }[];
        not_ready: { integration_package_id: string }[];
        unlisted: { integration_package_id: string; refusal: Problem }[];
      },
    };
  };

  const call = async (name: string, key = apiKey, extra: Record<string, string> = {}) =>
    callWith(name, headers(key, extra));

  /** `call` under any credential's headers: an API key's, an MCP instance token's, the chat's. */
  const callWith = async (name: string, sent: Record<string, string>) => {
    const res = await getTestApp().request("/api/credential-proxy/tools/call", {
      method: "POST",
      headers: { ...sent, "Content-Type": "application/json" },
      body: JSON.stringify({ integration_package_id: ID, name, arguments: {} }),
    });
    return {
      status: res.status,
      proxyStatus: res.headers.get("proxy-status"),
      body: (await res.json()) as Problem & { result?: { content: unknown[] } },
    };
  };

  const verdict = async () => {
    const res = await getTestApp().request(`/api/integrations/${ID}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { proxy_connection: { status: string } }).proxy_connection;
  };

  const exchanges = () =>
    [open, gated, scoped, forbidden, uncatalogued].reduce(
      (sum, server) => sum + server.requests.length,
      0,
    );

  afterEach(drainJournal);

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    clearAllCachesLocally();
    forgetProtocolEras();
    ctx = await createTestContext({ orgSlug: "acme" });
    apiKey = await seedKey();
    for (const server of [open, gated, scoped, forbidden, uncatalogued]) server.requests.length = 0;
  });

  describe("with nothing in reach", () => {
    it("is `optional`, listed through the shared target and never not ready", async () => {
      await seedProxyIntegration(ctx, browse(open));
      expect((await verdict()).status).toBe("optional");

      const { status, body } = await list({ integration_package_id: ID });
      expect(status).toBe(200);
      // Every tool is listed, the scope-gated one included: the server says which needs an account.
      expect(body.tools.map((tool) => [tool.remote_name, tool.connection_ids])).toEqual([
        ["read", []],
        ["operate", []],
      ]);
      expect(body.not_ready).toEqual([]);
      expect(body.unlisted).toEqual([]);
      expect(open.requests.length).toBeGreaterThan(0);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
      // The listing wrote the shared snapshot, which stands in for a caller's connections until
      // one of them has its own (`readToolSnapshots`), for any integration declaring auths.
      expect(toolSnapshotConnectionIds(browse(open), [{ id: "c1" }])).toEqual([null, "c1"]);
      expect(toolSnapshotConnectionIds(browse(open, false), [{ id: "c1" }])).toEqual([null, "c1"]);
    });

    it("is called without a credential, journaled without a connection", async () => {
      await seedProxyIntegration(ctx, browse(open));
      const called = await call("read");
      expect(called.status).toBe(200);
      expect(open.requests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
      const rows = await journaledCalls(ctx, ID);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.connectionId === null)).toBe(true);
      expect(await db.select().from(integrationConnections)).toEqual([]);
    });

    it("answers the server's 401 as upstream_connection_required, carrying the connect", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      const connectKey = await seedKey(["credential-proxy:call-own", "integrations:connect"]);
      const called = await call("read", connectKey, OFFERS);
      expect(called.status).toBe(502);
      expect(called.proxyStatus).toBe("appstrate; error=http_protocol_error; received-status=401");
      const [item] = called.body.errors!;
      expect(called.body.code).toBe("upstream_connection_required");
      expect(called.body.upstream_status).toBe(401);
      expect(called.body.detail).toContain("connect an account on this integration");
      expect(item).toMatchObject({ code: "not_connected", auth_key: "oauth" });
      expect(new URL(String(item!.connect_url)).pathname).toBe("/api/integrations/connect/start");
      // Nothing was ever sent with a credential, and nothing is flagged.
      expect(gated.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);

      // A listing the server refuses reports it once, in `unlisted`, carrying the connect: the
      // integration is never `not_ready`, so no other entry offers it.
      const listed = await list({ integration_package_id: ID }, connectKey, OFFERS);
      expect(listed.body.unlisted).toEqual([
        expect.objectContaining({
          integration_package_id: ID,
          refusal: expect.objectContaining({ code: "upstream_connection_required" }),
        }),
      ]);
      const [offered] = listed.body.unlisted[0]!.refusal.errors!;
      expect(offered).toMatchObject({ code: "not_connected", auth_key: "oauth" });
      expect(new URL(String(offered!.connect_url)).pathname).toBe(
        "/api/integrations/connect/start",
      );
      expect(listed.body.not_ready).toEqual([]);
    });

    it("calls a tool requiring scopes without a credential too: the server decides", async () => {
      await seedProxyIntegration(ctx, browse(open));
      const called = await call("operate");
      expect(called.status).toBe(200);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
    });

    it("answers a 403 insufficient_scope as upstream_connection_required, its scope the offer's", async () => {
      await seedProxyIntegration(ctx, browse(scoped));
      const connectKey = await seedKey(["credential-proxy:call-own", "integrations:connect"]);
      const called = await call("operate", connectKey, OFFERS);
      expect([called.status, called.body.code, called.body.upstream_status]).toEqual([
        502,
        "upstream_connection_required",
        403,
      ]);
      expect(called.body.errors).toEqual([
        expect.objectContaining({
          code: "not_connected",
          auth_key: "oauth",
          required_scopes: ["browsers:operate"],
          connect_url: expect.stringContaining("/api/integrations/connect/start"),
        }),
      ]);
    });

    it("adds only the challenge's catalogued scopes to the item's own, keeping the connect", async () => {
      const offered = async (server: FakeMcpServer, tool: string) => {
        await truncateAll();
        clearAllCachesLocally();
        ctx = await createTestContext({ orgSlug: "acme" });
        const key = await seedKey(["credential-proxy:call-own", "integrations:connect"]);
        await seedProxyIntegration(ctx, browse(server));
        const called = await call(tool, key, OFFERS);
        expect(called.body.code).toBe("upstream_connection_required");
        return called.body.errors![0]!;
      };
      // `read` requires no scope: the challenge's catalogued scope is added.
      expect(await offered(scoped, "read")).toMatchObject({
        required_scopes: ["browsers:operate"],
        connect_url: expect.stringContaining("/api/integrations/connect/start"),
      });
      // `operate` keeps its own; the challenge's uncatalogued scope is not asked, the link kept.
      expect(await offered(uncatalogued, "operate")).toMatchObject({
        required_scopes: ["browsers:operate"],
        connect_url: expect.stringContaining("/api/integrations/connect/start"),
      });
      expect(await offered(uncatalogued, "read")).toMatchObject({
        connect_url: expect.stringContaining("/api/integrations/connect/start"),
      });
    });

    it("answers a bare 403 as bad_gateway: a refusal, not a request for a credential", async () => {
      await seedProxyIntegration(ctx, browse(forbidden));
      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([502, "bad_gateway"]);
      expect(called.proxyStatus).toBe("appstrate; error=http_protocol_error; received-status=403");
      expect(called.body.errors).toBeUndefined();
    });

    it("is called without a credential through an MCP instance token and the chat's loopback token", async () => {
      await seedProxyIntegration(ctx, browse(open));
      const space = { "X-Space-Id": ctx.defaultSpaceId };
      const instance = await mcpInstanceDispatchHeaders(getTestApp(), ctx);
      const chat = loopbackHeaders(ctx, ctx.orgId, {
        orgRole: "owner",
        permissions: ["credential-proxy:call-own"],
        chatSessionId: "chat_optional",
      });
      for (const sent of [instance, chat]) {
        open.requests.length = 0;
        const called = await callWith("read", { ...sent, ...space });
        expect(called.status).toBe(200);
        expect(open.requests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
        expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
      }
      const rows = await journaledCalls(ctx, ID);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.connectionId === null)).toBe(true);
    });

    it("refuses `api_call` through the proxy: no credential to inject (credential_not_found)", async () => {
      await seedProxyIntegration(ctx, browse(open));
      const res = await getTestApp().request("/api/credential-proxy/proxy", {
        headers: headers(apiKey, {
          "X-Integration-Id": ID,
          "X-Target": `${open.origin}/anything`,
          "X-Session-Id": crypto.randomUUID(),
        }),
      });
      expect([res.status, ((await res.json()) as Problem).code]).toEqual([
        404,
        "credential_not_found",
      ]);
      expect(exchanges()).toBe(0);
    });

    it("refuses every call in a space that closes the credential proxy", async () => {
      await seedProxyIntegration(ctx, browse(open));
      await db
        .update(spaces)
        .set({ credentialProxyOpen: false })
        .where(eq(spaces.id, ctx.defaultSpaceId));
      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([403, "credential_proxy_closed"]);
      const listed = await list({ integration_package_id: ID });
      expect(listed.status).toBe(403);
      expect(exchanges()).toBe(0);
    });

    it("synchronizes the server without a credential", async () => {
      await seedProxyIntegration(ctx, browse(open));
      const res = await getTestApp().request(`/api/integrations/${ID}/discover`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      expect(open.requests.length).toBeGreaterThan(0);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
    });

    it("answers the sync's 401 as upstream_connection_required", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      const res = await getTestApp().request(`/api/integrations/${ID}/discover`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(502);
      expect(((await res.json()) as Problem).code).toBe("upstream_connection_required");
    });
  });

  describe("never without a credential on any other outcome, before any exchange", () => {
    it("must_choose: two of the caller's own connections", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN }, "acct-1");
      await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN }, "acct-2");
      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([409, "must_choose_connection"]);
      expect(exchanges()).toBe(0);
    });

    it("needs_reconnection: the caller's one connection is flagged", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      const id = await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      await db
        .update(integrationConnections)
        .set({ needsReconnection: true })
        .where(eq(integrationConnections.id, id));
      expect((await verdict()).status).toBe("needs_reconnection");
      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([409, "needs_reconnection"]);
      expect(exchanges()).toBe(0);
    });

    it("an enforced org default whose connection is gone", async () => {
      await seedProxyIntegration(ctx, browse(open));
      await db.insert(spaceIntegrationDefaults).values({
        spaceId: ctx.defaultSpaceId,
        integrationId: ID,
        connectionIds: [crypto.randomUUID()],
        enforce: true,
      });
      const callKey = await seedKey(["credential-proxy:call"]);
      expect((await verdict()).status).toBe("default_unavailable");
      const called = await call("read", callKey);
      expect([called.status, called.body.code]).toEqual([409, "pinned_connection_unavailable"]);
      expect(exchanges()).toBe(0);
    });

    it("call_permission_required: an enforced org default under `call-own` alone", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      const id = await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      await db.insert(spaceIntegrationDefaults).values({
        spaceId: ctx.defaultSpaceId,
        integrationId: ID,
        connectionIds: [id],
        enforce: true,
      });
      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([403, "call_permission_required"]);
      expect(exchanges()).toBe(0);
    });

    it("insufficient_scopes: the caller's connection lacks the tool's scope", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      const called = await call("operate");
      expect([called.status, called.body.code]).toEqual([409, "insufficient_scopes"]);
      expect(exchanges()).toBe(0);
    });

    it("a connection in reach is used, never bypassed", async () => {
      await seedProxyIntegration(ctx, browse(gated));
      await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      expect((await verdict()).status).toBe("ready");
      const called = await call("read");
      expect(called.status).toBe(200);
      expect(
        gated.requests.every((r) => r.headers.get("authorization") === `Bearer ${TOKEN}`),
      ).toBe(true);
    });
  });

  it("without the flag, an auth not required still needs a connection (`@appstrate/github-mcp`)", async () => {
    await seedProxyIntegration(ctx, browse(open, false));
    expect((await verdict()).status).toBe("none");
    const listed = await list({ integration_package_id: ID });
    expect(listed.body.tools.filter((tool) => tool.kind === "remote")).toEqual([]);
    expect(listed.body.not_ready.map((entry) => entry.integration_package_id)).toEqual([ID]);
    const called = await call("read");
    expect([called.status, called.body.code]).toEqual([404, "credential_not_found"]);
    expect(exchanges()).toBe(0);
  });

  describe("a required connection, its server read (listing, identity) with nothing in reach", () => {
    /** {@link browse}'s server behind an ordinary auth: no flag, the connection required. */
    const required = (server: FakeMcpServer, url = server.url): IntegrationManifest => {
      const manifest = browse(server, false);
      const { _meta: _auth, ...oauth } = manifest.auths!.oauth as Record<string, unknown>;
      return {
        ...manifest,
        source: { kind: "remote", remote: { url, transport: "streamable-http" } },
        auths: { oauth },
      } as unknown as IntegrationManifest;
    };

    const refresh = async (
      key: string,
      body: Record<string, unknown> = {},
      extra: Record<string, string> = {},
    ) => {
      const res = await getTestApp().request(`/api/integrations/${ID}/tool-snapshot/refresh`, {
        method: "POST",
        headers: { ...headers(key, extra), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        body: (await res.json()) as Problem & {
          tool_snapshot?: { connection_id: string | null; tool_count: number };
        },
      };
    };

    const discover = async () => {
      const res = await getTestApp().request(`/api/integrations/${ID}/discover`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      return { status: res.status, body: (await res.json()) as Problem };
    };

    const detailSnapshot = async () => {
      const res = await getTestApp().request(`/api/integrations/${ID}`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { tool_snapshot: { connection_id: string | null } | null })
        .tool_snapshot;
    };

    let readKey: string;
    beforeEach(async () => {
      readKey = await seedKey(["credential-proxy:call-own", "integrations:read"]);
    });

    it("lists the server without a credential into the shared snapshot, which the detail and policy read", async () => {
      await seedProxyIntegration(ctx, required(open));
      expect((await verdict()).status).toBe("none");

      const refreshed = await refresh(readKey);
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.tool_snapshot).toMatchObject({ connection_id: null, tool_count: 2 });
      expect(open.requests.length).toBeGreaterThan(0);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
      expect((await detailSnapshot())?.connection_id).toBeNull();

      const policy = await getTestApp().request(`/api/integrations/${ID}/tool-policy`, {
        headers: authHeaders(ctx),
      });
      const listed = ((await policy.json()) as { listed: { name: string }[] }).listed;
      expect(listed.map((tool) => tool.name).sort()).toEqual(["operate", "read"]);

      // Nothing is journaled on a connection, and none exists.
      const rows = await journaledCalls(ctx, ID);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.connectionId === null)).toBe(true);
      expect(await db.select().from(integrationConnections)).toEqual([]);
    });

    it("synchronizes the server's identity without a credential", async () => {
      await seedProxyIntegration(ctx, required(open));
      const synced = await discover();
      expect(synced.status).toBe(200);
      expect(open.requests.length).toBeGreaterThan(0);
      expect(open.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
    });

    it("answers the server's 401 as upstream_connection_required carrying the connect, recording nothing", async () => {
      await seedProxyIntegration(ctx, required(gated));
      const connectKey = await seedKey([
        "credential-proxy:call-own",
        "integrations:read",
        "integrations:connect",
      ]);
      const refreshed = await refresh(connectKey, {}, OFFERS);
      expect([refreshed.status, refreshed.body.code, refreshed.body.upstream_status]).toEqual([
        502,
        "upstream_connection_required",
        401,
      ]);
      const [item] = refreshed.body.errors!;
      expect(item).toMatchObject({ code: "not_connected", auth_key: "oauth" });
      expect(new URL(String(item!.connect_url)).pathname).toBe("/api/integrations/connect/start");
      expect(gated.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
      expect(await detailSnapshot()).toBeNull();

      const synced = await discover();
      expect([synced.status, synced.body.code]).toEqual([502, "upstream_connection_required"]);
    });

    it("keeps a bare 403 a bad_gateway", async () => {
      await seedProxyIntegration(ctx, required(forbidden));
      const refreshed = await refresh(readKey);
      expect([refreshed.status, refreshed.body.code]).toEqual([502, "bad_gateway"]);
    });

    it("is not attempted when the URL renders only from a connection's variables", async () => {
      // An api_key auth: an oauth2 one's authorization server would be discovered per connection.
      await seedProxyIntegration(ctx, {
        ...remoteIntegrationManifest({
          name: ID,
          url: "{$variable.base_url}/mcp",
          tools_policy: { read: {} },
          auths: { api_key: bearerApiKeyAuth(["{$variable.base_url}/**"]) },
        }),
        variables: {
          schema: {
            type: "object",
            properties: { base_url: { type: "string" } },
            required: ["base_url"],
          },
        },
      } as IntegrationManifest);

      const refreshed = await refresh(readKey);
      expect([refreshed.status, refreshed.body.code]).toEqual([404, "credential_not_found"]);
      const synced = await discover();
      expect([synced.status, synced.body.code]).toEqual([409, "integration_not_connected"]);
      expect(exchanges()).toBe(0);
    });

    it("never calls a tool without a connection, the shared snapshot recorded or not", async () => {
      await seedProxyIntegration(ctx, required(open));
      expect((await refresh(readKey)).status).toBe(200);
      open.requests.length = 0;

      const called = await call("read");
      expect([called.status, called.body.code]).toEqual([404, "credential_not_found"]);
      const listed = await list({ integration_package_id: ID });
      expect(listed.body.tools.filter((tool) => tool.kind === "remote")).toEqual([]);
      expect(listed.body.not_ready.map((entry) => entry.integration_package_id)).toEqual([ID]);
      expect(exchanges()).toBe(0);
    });

    it("lists through a connection in reach, the later listing summarising the detail", async () => {
      await seedProxyIntegration(ctx, required(open));
      expect((await refresh(readKey)).body.tool_snapshot?.connection_id).toBeNull();
      const id = await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      open.requests.length = 0;

      const refreshed = await refresh(readKey);
      expect(refreshed.body.tool_snapshot?.connection_id).toBe(id);
      expect(open.requests.length).toBeGreaterThan(0);
      expect(open.requests.every((r) => r.headers.get("authorization") === `Bearer ${TOKEN}`)).toBe(
        true,
      );
      expect((await detailSnapshot())?.connection_id).toBe(id);
    });

    it("judges the catalog by the shared listing until the caller's connection lists the server", async () => {
      await seedProxyIntegration(ctx, required(open));
      expect((await refresh(readKey)).body.tool_snapshot?.connection_id).toBeNull();
      // A tool only the read without a credential showed.
      await recordToolSnapshot({
        orgId: ctx.orgId,
        packageId: ID,
        connectionId: null,
        tools: [{ name: "anonymous_only", inputSchema: { type: "object" } }],
        truncated: true,
      });

      const detail = async () => {
        const res = await getTestApp().request(`/api/integrations/${ID}`, {
          headers: authHeaders(ctx),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          tool_catalog: { name: string }[];
          tool_snapshot: { connection_id: string | null } | null;
        };
        return {
          catalog: body.tool_catalog.map((tool) => tool.name).sort(),
          connectionId: body.tool_snapshot?.connection_id,
        };
      };
      const policyListed = async () => {
        const res = await getTestApp().request(`/api/integrations/${ID}/tool-policy`, {
          headers: authHeaders(ctx),
        });
        expect(res.status).toBe(200);
        const { listed } = (await res.json()) as { listed: { name: string }[] };
        return listed.map((tool) => tool.name).sort();
      };

      // No connection: the shared listing is the caller's.
      expect(await detail()).toEqual({
        catalog: ["anonymous_only", "operate", "read"],
        connectionId: null,
      });
      expect(await policyListed()).toEqual(["anonymous_only", "operate", "read"]);

      // The caller's connection lists the server: its listing alone judges their catalog.
      const id = await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN });
      expect((await refresh(readKey)).body.tool_snapshot?.connection_id).toBe(id);
      expect(await detail()).toEqual({ catalog: ["operate", "read"], connectionId: id });
      expect(await policyListed()).toEqual(["operate", "read"]);
    });

    it("never goes without a credential on any other selection outcome, before any exchange", async () => {
      await seedProxyIntegration(ctx, required(open));
      readKey = await seedKey([
        "credential-proxy:call",
        "credential-proxy:call-own",
        "integrations:read",
      ]);
      // A colleague's connection shared into the space, which `credential-proxy:call` reaches: a
      // choice, never bypassed.
      const colleague = await memberContext(ctx, "member");
      const theirs = await seedProxyConnection(colleague, ID, "oauth", { access_token: TOKEN });
      await seedShares(theirs, [ctx.defaultSpaceId]);
      expect((await refresh(readKey)).body.code).toBe("must_choose_connection");

      // The caller's own connection, flagged for reconnection.
      const own = await seedProxyConnection(ctx, ID, "oauth", { access_token: TOKEN }, "acct-2");
      await db
        .update(integrationConnections)
        .set({ needsReconnection: true })
        .where(eq(integrationConnections.id, own));
      expect((await refresh(readKey)).body.code).toBe("needs_reconnection");

      // A connection named that is not the caller's to use.
      const named = await refresh(readKey, { connection_id: crypto.randomUUID() });
      expect([named.status, named.body.code]).toEqual([404, "credential_not_found"]);
      expect(exchanges()).toBe(0);
    });
  });
});
