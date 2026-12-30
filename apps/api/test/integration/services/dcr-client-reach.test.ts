// SPDX-License-Identifier: Apache-2.0

/**
 * Auto-provisioned (DCR) OAuth clients serve the whole organization (#1870, #2578): the first
 * connect from any space registers one client per (org, integration, auth, authorization server),
 * reaching every space (a machine client's reach is checked in the schema), every other space reuses it, and the connections it mints serve the whole org. A client
 * of narrower reach, a manual one, never shadows it.
 *
 * A loopback server plays the remote MCP server and its authorization server
 * (RFC 9728 → RFC 8414 → RFC 7591) and counts the registrations it receives. Like Calendly's, it
 * refuses a client name holding anything but letters, digits, hyphens and spaces.
 */

import { readCredentialRevision } from "../../helpers/refresh-fixtures.ts";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  WHOLE_ORG_ACCESS,
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
} from "../../helpers/seed.ts";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { persistCredentialBundle } from "../../../src/services/integration-connections.ts";
import {
  resolveConnectClient,
  resolveIntegrationClientById,
} from "../../../src/services/oauth-clients.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import { usableInSpace } from "../../../src/services/connection-reach.ts";
import {
  integrationCallbackUrl,
  integrationCallbackUrlFor,
} from "../../../src/lib/integration-callback-url.ts";
import { refreshConnectionCredential } from "../../../src/services/integration-token-refresh.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";

const REMOTE = "@myorg/remote-mcp";
const AUTH_KEY = "oauth";

interface AuthServer {
  base: string;
  registrations: number;
  /** The `scope` of the last registration received. */
  registeredScope?: string;
  /** The `grant_types` of the last registration received. */
  registeredGrants?: string[];
  /** What the registration answer states of the client's authentication. */
  registeredAs: { token_endpoint_auth_method?: string; client_secret?: string };
  /** What the metadata lists as `grant_types_supported`; `null`: it lists none. */
  grantTypes: string[] | null;
  /** The `client_id` of every refresh-token grant received. */
  refreshedBy: string[];
  stop: () => void;
}

function startAuthServer(): AuthServer {
  const handle: AuthServer = {
    base: "",
    registrations: 0,
    registeredAs: { token_endpoint_auth_method: "none" },
    grantTypes: null,
    refreshedBy: [],
    stop: () => {},
  };
  let n = 0;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = `${url.protocol}//${url.host}`;
      if (req.method === "GET" && url.pathname === "/mcp") {
        return new Response("unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json({ resource: `${base}/mcp`, authorization_servers: [base] });
      }
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          ...(handle.grantTypes ? { grant_types_supported: handle.grantTypes } : {}),
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (req.method === "POST" && url.pathname === "/oauth/register") {
        const body = (await req.json()) as {
          redirect_uris: string[];
          scope?: string;
          grant_types?: string[];
          client_name: string;
        };
        if (!/^[A-Za-z0-9 -]+$/.test(body.client_name)) {
          return json({ error: "invalid_client_metadata" }, 400);
        }
        handle.registrations++;
        handle.registeredScope = body.scope;
        handle.registeredGrants = body.grant_types;
        return json(
          {
            client_id: `dcr-${++n}`,
            ...handle.registeredAs,
            redirect_uris: body.redirect_uris,
          },
          201,
        );
      }
      if (req.method === "POST" && url.pathname === "/oauth/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") !== "refresh_token") return json({ error: "unsupported" }, 400);
        handle.refreshedBy.push(form.get("client_id") ?? "");
        return json({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  handle.base = `http://localhost:${server.port}`;
  handle.stop = () => server.stop(true);
  return handle;
}

describe("auto-provisioned OAuth clients serving the whole org", () => {
  let as: AuthServer;
  let manifest: IntegrationManifest;
  let auth: AfpsManifestAuth;
  let ctx: TestContext;
  let actor: Actor;
  let spaceA: SpaceScope;
  let spaceB: SpaceScope;

  let restoreEgress: () => void;
  beforeAll(() => {
    restoreEgress = allowLoopbackOAuthEgress();
    as = startAuthServer();
    auth = {
      type: "oauth2",
      token_endpoint_auth_method: "none",
      required_scopes: ["read"],
      authorized_uris: [`${as.base}/**`],
      delivery: { http: { in: "header", name: "Authorization", value: "{$credential.token}" } },
    } as unknown as AfpsManifestAuth;
    manifest = {
      type: "integration",
      schema_version: "0.1",
      name: REMOTE,
      version: "1.0.0",
      display_name: "Remote MCP",
      source: {
        kind: "remote",
        remote: { url: `${as.base}/mcp`, transport: "streamable-http" },
      },
      auths: { [AUTH_KEY]: auth },
      tools_policy: { publish: { required_scopes: { [AUTH_KEY]: ["write"] } } },
    } as unknown as IntegrationManifest;
  });
  afterAll(() => {
    as.stop();
    restoreEgress();
  });

  beforeEach(async () => {
    await truncateAll();
    as.registrations = 0;
    as.registeredAs = { token_endpoint_auth_method: "none" };
    as.grantTypes = ["authorization_code", "refresh_token"];
    as.refreshedBy = [];
    ctx = await createTestContext({ orgSlug: "myorg" });
    actor = { type: "user", id: ctx.user.id };
    spaceA = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const b = await seedSpace({ orgId: ctx.orgId, name: "B" });
    spaceB = { orgId: ctx.orgId, spaceId: b.id };
    await seedPackage({
      id: REMOTE,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
  });

  /** The client a connect flow from `scope` uses — the calls `OAuth2Strategy.begin` makes. */
  async function connectClientRef(scope: SpaceScope): Promise<string> {
    const resolved = await ensureIntegrationOAuthClient(scope, REMOTE, AUTH_KEY, manifest, auth);
    return resolveConnectClient(REMOTE, AUTH_KEY, manifest, auth, resolved).clientRef;
  }

  /** A completed connect from `scope`: the callback's insert. Returns the connection id. */
  async function connect(scope: SpaceScope, accountId: string): Promise<string> {
    const clientRef = await connectClientRef(scope);
    const conn = await persistCredentialBundle(
      { kind: "insert", scope, actor },
      { credentials: { token: "at" }, packageId: REMOTE, authKey: AUTH_KEY, accountId, clientRef },
    );
    return conn!.id;
  }

  /**
   * A machine client as registered before clients were bound to their server (issuer NULL, the
   * shared callback); `bound` gives it this server's issuer and tag. Always reaching every space.
   */
  function seedLegacyClient(clientId = "legacy", bound = false): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: REMOTE,
      authKey: AUTH_KEY,
      access: WHOLE_ORG_ACCESS,
      clientId,
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      autoProvisioned: true,
      ...(bound
        ? { issuer: as.base, redirectUri: integrationCallbackUrlFor(as.base) }
        : { redirectUri: integrationCallbackUrl() }),
    });
  }

  async function usableIds(spaceId: string): Promise<string[]> {
    const rows = await db
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(usableInSpace(spaceId, actor));
    return rows.map((r) => r.id).sort();
  }

  it("registers one org client in A that B reuses; both connections serve the org", async () => {
    const fromA = await connect(spaceA, "alice@a");
    const fromB = await connect(spaceB, "alice@b");
    expect(as.registrations).toBe(1);

    const clients = await db.select().from(integrationOauthClients);
    expect(clients).toHaveLength(1);
    // A machine client is found by its issuer, never the default (no flow or picker reads it).
    expect(clients[0]).toMatchObject({
      allTeamSpaces: true,
      autoProvisioned: true,
      isDefault: false,
    });

    const conns = await db.select().from(integrationConnections);
    expect(conns.find((c) => c.id === fromA)).toMatchObject({
      spaceId: null,
      originSpaceId: spaceA.spaceId,
      clientRef: clients[0]!.id,
    });
    expect(conns.find((c) => c.id === fromB)).toMatchObject({
      spaceId: null,
      originSpaceId: spaceB.spaceId,
      clientRef: clients[0]!.id,
    });
    for (const scope of [spaceA, spaceB]) {
      expect(await usableIds(scope.spaceId)).toEqual([fromA, fromB].sort());
      expect(
        await resolveIntegrationClientById(clients[0]!.id, scope, REMOTE, AUTH_KEY, "none"),
      ).toEqual({
        clientId: clients[0]!.clientId!,
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
        issuer: as.base,
      });
    }
  });

  it("registers the scopes of the tools beside the required ones", async () => {
    await connectClientRef(spaceA);
    expect(as.registeredScope?.split(" ")).toEqual(expect.arrayContaining(["read", "write"]));
  });

  it("asks for refresh tokens as the server lists them, else as the manifest says", async () => {
    const says = (issuance: string) =>
      ({
        ...auth,
        _meta: { "dev.appstrate/oauth": { refresh_token_issuance: issuance } },
      }) as AfpsManifestAuth;
    const code = ["authorization_code"];
    const both = ["authorization_code", "refresh_token"];
    for (const [listed, declared, asked] of [
      [both, says("not_supported"), both],
      [code, says("default"), code],
      [null, says("default"), both],
      [null, says("not_supported"), code],
      [null, auth, code],
    ] as const) {
      as.grantTypes = listed ? [...listed] : null;
      clearAllCachesLocally();
      await db.delete(integrationOauthClients);
      await ensureIntegrationOAuthClient(spaceA, REMOTE, AUTH_KEY, manifest, declared);
      expect(as.registeredGrants).toEqual(asked);
    }
  });

  it("takes the server's stated method, not a stray secret, for the client it registered", async () => {
    const client_secret = "stray";
    as.registeredAs = { token_endpoint_auth_method: "none", client_secret };
    await connectClientRef(spaceA);
    const [client] = await db.select().from(integrationOauthClients);
    expect(client).toMatchObject({ tokenEndpointAuthMethod: "none", clientSecretEncrypted: "" });

    for (const refused of [
      { client_secret },
      { token_endpoint_auth_method: "client_secret_basic", client_secret },
    ]) {
      as.registeredAs = refused;
      await db.delete(integrationOauthClients);
      await expect(connectClientRef(spaceA)).rejects.toThrow(/although Appstrate requested/);
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
    }
  });

  it("concurrent connects from two spaces leave one client row", async () => {
    const refs = await Promise.all([connectClientRef(spaceA), connectClientRef(spaceB)]);
    const clients = await db.select().from(integrationOauthClients);
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ allTeamSpaces: true });
    expect(refs).toEqual([clients[0]!.id, clients[0]!.id]);
  });

  it("a manual client of narrower reach excludes no org row from its space", async () => {
    const conn = await connect(spaceA, "alice@a");
    // A manual client reaching B, chosen there, which B chose as its default.
    const manual = await seedOAuthClient({
      orgId: ctx.orgId,
      access: { spaceIds: [spaceB.spaceId] },
      integrationId: REMOTE,
      authKey: AUTH_KEY,
      clientId: "manual",
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
    });
    await seedSpaceClientChoice(spaceB.spaceId, REMOTE, AUTH_KEY, manual);
    expect(await usableIds(spaceB.spaceId)).toEqual([conn]);
    expect(await usableIds(spaceA.spaceId)).toEqual([conn]);
  });

  it("every space reuses the registered machine client, whatever clients it holds", async () => {
    const legacy = await seedLegacyClient("legacy", true);
    expect(await connectClientRef(spaceA)).toBe(legacy);
    expect(await connectClientRef(spaceB)).toBe(legacy);
    expect(as.registrations).toBe(0);
  });

  /** A refresh of `connectionId` forced by an upstream 401, as the proxy runs it. */
  async function forceRefresh(connectionId: string, authDef: AfpsManifestAuth) {
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId));
    return refreshConnectionCredential({
      connection: { ...row!, credentialRevision: (await readCredentialRevision(connectionId))! },
      integrationId: REMOTE,
      manifest,
      authDef,
      trigger: {
        kind: "rejected",
        revision: null,
        reach: { spaceId: spaceA.spaceId, actor },
      },
    });
  }

  async function connectThrough(clientRef: string): Promise<string> {
    const conn = await persistCredentialBundle(
      { kind: "insert", scope: spaceA, actor },
      {
        credentials: { access_token: "at", refresh_token: "rt" },
        packageId: REMOTE,
        authKey: AUTH_KEY,
        accountId: "alice@a",
        clientRef,
      },
    );
    return conn!.id;
  }

  it("refreshes a connection of a bound client against its own server", async () => {
    const id = await connectThrough(await connectClientRef(spaceA));
    expect((await forceRefresh(id, auth)).status).toBe("refreshed");
    const [client] = await db.select().from(integrationOauthClients);
    expect(client).toMatchObject({
      issuer: as.base,
      redirectUri: integrationCallbackUrlFor(as.base),
    });
    expect(as.refreshedBy).toEqual([client!.clientId!]);
  });

  it("a legacy row (issuer NULL, shared callback) refreshes its connection and serves no new flow", async () => {
    const legacy = await seedLegacyClient();
    const id = await connectThrough(legacy);
    // Unbound, its server is the manifest's: one declaring an issuer still refreshes it.
    expect((await forceRefresh(id, { ...auth, issuer: as.base })).status).toBe("refreshed");
    expect(as.refreshedBy).toEqual(["legacy"]);
    // A manifest declaring neither issuer nor token_endpoint names no server to refresh at.
    expect((await forceRefresh(id, auth)).status).not.toBe("refreshed");
    expect(await connectClientRef(spaceA)).not.toBe(legacy);
  });
});
