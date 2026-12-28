// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth Client ID Metadata Documents for integration connections (#2076, MCP 2026-07-28 client
 * registration): an auto-provisioned auth (remote MCP, `token_endpoint_auth_method: none`) whose
 * authorization server advertises `client_id_metadata_document_supported` (and RFC 9207 `iss`)
 * connects with this instance's document OF THAT SERVER as `client_id` — nothing registered,
 * nothing stored, the server's own tagged redirect URI — when `APP_URL` is public https and
 * `INTEGRATION_OAUTH_CIMD` is not `off`; it falls back to DCR otherwise.
 *
 * A loopback server plays the MCP server and its authorization-server metadata (RFC 9728 → RFC
 * 8414, + RFC 7591 registration it counts). Its authorize endpoint fronts a CONFORMANT server
 * (`strict-authorization-server.ts`) and adds `iss`; the token endpoint is the conformant one's,
 * registered with the document URL as its public client, so the exchange and the refresh are
 * protocol-checked.
 */

import { readCredentialRevision } from "../../helpers/refresh-fixtures.ts";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  createStrictAuthorizationServer,
  allowLoopbackOAuthEgress,
  type StrictAuthorizationServer,
} from "../../helpers/strict-authorization-server.ts";
import {
  integrationConnections,
  integrationOauthClients,
  spacePackages,
} from "@appstrate/db/schema";
import { refreshConnectionCredential } from "../../../src/services/integration-token-refresh.ts";
import {
  readIntegrationAuth,
  saveIntegrationConnection,
} from "../../../src/services/integration-connections.ts";
import {
  createAutoProvisionedClient,
  createIntegrationOAuthClient,
  resolveConnectClient,
  resolveIntegrationClientById,
  SYSTEM_GOVERNOR,
} from "../../../src/services/oauth-clients.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import { oauthStateStore } from "../../../src/services/connect/oauth-state-store.ts";
import { initiateIntegrationOAuth } from "@appstrate/connect";
import {
  authorizationServerTag,
  integrationCallbackUrlFor,
} from "../../../src/lib/integration-callback-url.ts";
import { presentsClientMetadataDocument } from "../../../src/lib/integration-client-metadata.ts";
import { decryptCredentialsToStringMap } from "@appstrate/connect";
import { _setSystemPackagesForTesting } from "../../../src/services/system-packages.ts";
import type { SystemPackageEntry } from "@appstrate/core/system-packages";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();
const INTEGRATION = "@myorg/remote-mcp";
const AUTH_KEY = "oauth";
const PUBLIC_APP_URL = "https://appstrate.example.com";
const CALLBACK = `${PUBLIC_APP_URL}/api/integrations/callback`;

const documentUrl = (issuer: string, appUrl = PUBLIC_APP_URL) =>
  `${appUrl}/oauth/client-metadata/${Buffer.from(issuer).toString("base64url")}.json`;
const documentName = (issuer: string) => `${Buffer.from(issuer).toString("base64url")}.json`;

interface Advertise {
  cimd: boolean;
  registration: boolean;
  /** RFC 9207: advertise `authorization_response_iss_parameter_supported` and send `iss`. */
  iss?: boolean;
  /** RFC 8414 `code_challenge_methods_supported` (default `["S256"]`; `null` omits it). */
  pkce?: string[] | null;
  /** RFC 8414 `scopes_supported` (omitted by default). */
  scopes?: string[];
  /** The status every metadata probe answers instead of the document. */
  metadataStatus?: number;
  /** The status the OIDC probes answer instead (default `metadataStatus`). */
  oidcStatus?: number;
  /** The MCP server publishes no protected-resource metadata (RFC 9728). */
  noResourceMetadata?: boolean;
  /** The MCP server accepts connections and never answers. */
  silentMcpServer?: boolean;
  /** The path of the published `resource` (default `/mcp`). */
  resourcePath?: string;
  /** The published `authorization_servers`, given the server's own (default: that one alone). */
  authorizationServers?: (own: string) => string[];
  /** The metadata names the provider's own authorization endpoint, which is on another origin. */
  copiesProviderEndpoints?: boolean;
  /** The metadata's `authorization_endpoint` (default: the server's own; `null` omits it). */
  authorizationEndpoint?: string | null;
}

/** The remote MCP server and its authorization server's metadata, fronting `provider`. */
interface MetadataServer {
  base: string;
  /** The requests a `silentMcpServer` left unanswered. */
  unanswered: number;
  registrations: number;
  registeredScope?: string;
  /** Set once the conformant server exists (its client id is this server's document URL). */
  provider: StrictAuthorizationServer | null;
  stop: () => void;
}

function startMetadataServer(advertise: Advertise): MetadataServer {
  const handle: MetadataServer = {
    base: "",
    unanswered: 0,
    registrations: 0,
    provider: null,
    stop: () => {},
  };
  const iss = advertise.iss ?? true;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = `${url.protocol}//${url.host}`;
      if (advertise.silentMcpServer && /^\/(mcp|\.well-known\/oauth-prot)/.test(url.pathname)) {
        handle.unanswered++;
        return new Promise<Response>(() => {});
      }
      if (advertise.noResourceMetadata && /^\/(mcp|\.well-known\/oauth-prot)/.test(url.pathname)) {
        return new Response("no", { status: 404 });
      }
      if (url.pathname === "/mcp") {
        return new Response("unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json({
          resource: `${base}${advertise.resourcePath ?? "/mcp"}`,
          authorization_servers: advertise.authorizationServers?.(base) ?? [base],
        });
      }
      const probeStatus = url.pathname.includes("openid-configuration")
        ? (advertise.oidcStatus ?? advertise.metadataStatus)
        : url.pathname.startsWith("/.well-known/oauth-authorization-server")
          ? advertise.metadataStatus
          : undefined;
      if (probeStatus) return new Response("no", { status: probeStatus });
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: base,
          authorization_endpoint: advertise.copiesProviderEndpoints
            ? handle.provider!.authorizationEndpoint
            : advertise.authorizationEndpoint === undefined
              ? `${base}/authorize`
              : (advertise.authorizationEndpoint ?? undefined),
          token_endpoint: handle.provider!.tokenEndpoint,
          grant_types_supported: ["authorization_code", "refresh_token"],
          ...(advertise.pkce === null
            ? {}
            : { code_challenge_methods_supported: advertise.pkce ?? ["S256"] }),
          ...(advertise.scopes ? { scopes_supported: advertise.scopes } : {}),
          ...(iss ? { authorization_response_iss_parameter_supported: true } : {}),
          ...(advertise.registration ? { registration_endpoint: `${base}/register` } : {}),
          ...(advertise.cimd ? { client_id_metadata_document_supported: true } : {}),
        });
      }
      if (url.pathname === "/authorize") {
        // The conformant server decides; this one only stamps its `iss` on the way back.
        const upstream = await fetch(`${handle.provider!.authorizationEndpoint}${url.search}`, {
          redirect: "manual",
        });
        const location = upstream.headers.get("Location");
        if (!location) return upstream;
        const back = new URL(location);
        if (iss) back.searchParams.set("iss", base);
        return new Response(null, { status: 302, headers: { Location: back.toString() } });
      }
      if (req.method === "POST" && url.pathname === "/register") {
        const body = (await req.json()) as { redirect_uris: string[]; scope?: string };
        handle.registrations++;
        handle.registeredScope = body.scope;
        return json(
          {
            client_id: `dcr-${handle.registrations}`,
            token_endpoint_auth_method: "none",
            redirect_uris: body.redirect_uris,
          },
          201,
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  handle.base = `http://localhost:${server.port}`;
  handle.stop = () => server.stop(true);
  return handle;
}

function setEnv(name: "APP_URL" | "INTEGRATION_OAUTH_CIMD", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  resetEnvCache();
}

let previous: { appUrl?: string; cimd?: string };
let restoreEgress: () => void;

beforeAll(() => {
  previous = { appUrl: process.env.APP_URL, cimd: process.env.INTEGRATION_OAUTH_CIMD };
  restoreEgress = allowLoopbackOAuthEgress();
});

afterAll(() => {
  restoreEgress();
  setEnv("INTEGRATION_OAUTH_CIMD", previous.cimd);
  setEnv("APP_URL", previous.appUrl);
});

describe("GET /oauth/client-metadata/{document} (public)", () => {
  beforeEach(() => setEnv("APP_URL", PUBLIC_APP_URL));

  it("serves the document of the server its name encodes, naming that server's redirect URI", async () => {
    const issuer = "https://mcp.notion.com";
    const res = await app.request(`/oauth/client-metadata/${documentName(issuer)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.json()).toEqual({
      client_id: documentUrl(issuer),
      client_name: "Appstrate (appstrate.example.com)",
      client_uri: PUBLIC_APP_URL,
      redirect_uris: [`${CALLBACK}/cimd/${authorizationServerTag(issuer)}`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  it("serves no shared document", async () => {
    expect((await app.request("/oauth/client-metadata.json")).status).toBe(404);
  });

  it("serves an http issuer only on a host the operator allowlisted", async () => {
    // `localhost` is allowlisted for this file (`allowLoopbackOAuthEgress`).
    expect(
      (await app.request(`/oauth/client-metadata/${documentName("http://localhost:9999")}`)).status,
    ).toBe(200);
    expect(
      (await app.request(`/oauth/client-metadata/${documentName("http://idp.example.com")}`))
        .status,
    ).toBe(404);
  });

  it("presents a document exactly when the route serves it, at the name bound", async () => {
    setEnv("INTEGRATION_OAUTH_CIMD", undefined);
    // base64url of n bytes is ceil(4n/3) characters: 1532 bytes name 2048 with `.json`, 1533 name 2049.
    const prefix = "https://idp.example.com/";
    for (const [bytes, served] of [
      [1532, true],
      [1533, false],
    ] as const) {
      const issuer = prefix + "a".repeat(bytes - prefix.length);
      expect(documentName(issuer).length).toBe(served ? 2048 : 2049);
      expect((await app.request(`/oauth/client-metadata/${documentName(issuer)}`)).status).toBe(
        served ? 200 : 404,
      );
      expect(
        presentsClientMetadataDocument({
          issuer,
          clientIdMetadataDocumentSupported: true,
          authorizationResponseIssParameterSupported: true,
        }),
      ).toBe(served);
    }
  });

  it("404s a name encoding no admissible issuer, a non-canonical one, or an overlong one", async () => {
    const overlong = documentName(`https://idp.example.com/${"a".repeat(1600)}`);
    expect(overlong.length).toBeGreaterThan(2048);
    expect(
      (await app.request(`/oauth/client-metadata/${documentName("https://idp.example.com/ok")}`))
        .status,
    ).toBe(200);
    // "aHR0cHM6Ly9hLmJ" decodes like "aHR0cHM6Ly9hLmI" (base64url("https://a.b")): non-canonical.
    for (const name of [
      documentName("not a url"),
      documentName("ftp://idp.example.com"),
      "aHR0cHM6Ly9hLmJ.json",
      "x.txt",
      overlong,
    ]) {
      expect((await app.request(`/oauth/client-metadata/${name}`)).status).toBe(404);
    }
  });
});

describe("auto-provisioned client: CIMD first, DCR as fallback", () => {
  let ctx: TestContext;
  let meta: MetadataServer;
  let restoreSystem: (() => void) | undefined;

  /** Install the remote integration on a fresh metadata server, its provider bound to `clientId`. */
  async function install(
    advertise: Advertise,
    opts: {
      method?: "none" | "client_secret_post";
      clientSecret?: string;
      clientId?: string;
      /** A system package id the platform vouches for (the installed integration's by default). */
      system?: string | true;
      /** The provider issues no refresh token (it waits for a flag connect never sends). */
      withholdsRefreshToken?: boolean;
      /** The auth declares the metadata server as its `issuer`. */
      declaresIssuer?: boolean;
      /** The auth's declared `token_endpoint`. */
      tokenEndpoint?: string;
      /** The auth declares both endpoints, `token_endpoint` being the provider's by default. */
      declaresEndpoints?: boolean;
      /** The path of the declared `authorization_endpoint` (default `/authorize`). */
      authorizationPath?: string;
      /** The auth's declared `resource`. */
      resource?: string;
      /** The auth's `code_challenge_methods_supported` (default `["S256"]`; `null` omits it). */
      pkceMethods?: string[] | null;
      /** The path of `source.remote.url` (default `/mcp`). */
      path?: string;
    } = {},
  ): Promise<void> {
    meta = startMetadataServer(advertise);
    meta.provider = createStrictAuthorizationServer({
      subject: "account-1",
      clientId: opts.clientId ?? documentUrl(meta.base),
      ...(opts.clientSecret ? { clientSecret: opts.clientSecret } : {}),
      ...(opts.clientSecret ? {} : { acceptedAuthMethods: ["none"] as const }),
      ...(opts.withholdsRefreshToken ? { offlineParam: { name: "never_sent", value: "1" } } : {}),
      expiresIn: 60,
    });
    const tokenEndpoint =
      opts.tokenEndpoint ?? (opts.declaresEndpoints ? meta.provider.tokenEndpoint : undefined);
    const manifest = remoteIntegrationManifest({
      name: INTEGRATION,
      url: `${meta.base}${opts.path ?? "/mcp"}`,
      auths: {
        [AUTH_KEY]: {
          type: "oauth2",
          tokenEndpointAuthMethod: opts.method ?? "none",
          requiredScopes: ["read"],
          ...(opts.pkceMethods === null
            ? {}
            : { codeChallengeMethodsSupported: opts.pkceMethods ?? ["S256"] }),
          ...(opts.declaresIssuer ? { issuer: meta.base } : {}),
          ...(opts.declaresEndpoints
            ? {
                authorizationEndpoint: advertise.copiesProviderEndpoints
                  ? meta.provider.authorizationEndpoint
                  : `${meta.base}${opts.authorizationPath ?? "/authorize"}`,
              }
            : {}),
          ...(tokenEndpoint ? { tokenEndpoint } : {}),
          ...(opts.resource ? { resource: opts.resource } : {}),
        },
      },
    });
    const system = opts.system === true;
    if (opts.system) {
      // The boot registry, which answers a system package's manifest by id.
      const id = system ? INTEGRATION : (opts.system as string);
      restoreSystem = _setSystemPackagesForTesting(
        new Map([
          [id, { packageId: id, type: "integration", manifest } as unknown as SystemPackageEntry],
        ]),
      );
    }
    await seedPackage({
      id: INTEGRATION,
      orgId: system ? null : ctx.orgId,
      type: "integration",
      source: system ? "system" : "local",
      draftManifest: manifest,
    });
    await db
      .insert(spacePackages)
      .values({ enabled: true, spaceId: ctx.defaultSpaceId, packageId: INTEGRATION });
  }

  /** The client a connect from the default space takes — the calls `OAuth2Strategy.begin` makes. */
  async function connectClient() {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const { manifest, auth } = await readIntegrationAuth(scope, INTEGRATION, AUTH_KEY);
    const resolved = await ensureIntegrationOAuthClient(
      scope,
      INTEGRATION,
      AUTH_KEY,
      manifest as IntegrationManifest,
      auth as AfpsManifestAuth,
    );
    const picked = resolveConnectClient(
      INTEGRATION,
      AUTH_KEY,
      manifest as IntegrationManifest,
      auth as AfpsManifestAuth,
      resolved,
    );
    return { resolved, picked };
  }

  /** POST …/connect/oauth2 → the authorize URL and its `state`. */
  async function begin(body: { connection_id?: string } = {}): Promise<URL> {
    const res = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    expect(res.status).toBe(200);
    return new URL(((await res.json()) as { auth_url: string }).auth_url);
  }

  /** POST …/connect/oauth2, the raw response. */
  const postConnect = (body: { connection_id?: string } = {}) =>
    app.request(`/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  /** The browser's consent hop: the URL the authorization server sends it back to. */
  async function consent(authUrl: URL): Promise<URL> {
    const res = await fetch(authUrl, { redirect: "manual" });
    expect(res.status).toBe(302);
    return new URL(res.headers.get("Location")!);
  }

  /** Refresh `connection` as a resolver does once the upstream rejected its token. */
  async function refresh(connection: typeof integrationConnections.$inferSelect) {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const { manifest, auth } = await readIntegrationAuth(scope, INTEGRATION, AUTH_KEY);
    return refreshConnectionCredential({
      connection: {
        ...connection,
        credentialRevision: (await readCredentialRevision(connection.id))!,
      },
      integrationId: INTEGRATION,
      manifest: manifest as IntegrationManifest,
      authDef: auth as AfpsManifestAuth,
      trigger: {
        kind: "rejected",
        revision: null,
        reach: { spaceId: scope.spaceId, actor: { type: "user", id: ctx.user.id } },
      },
    });
  }

  /** The callback page's text, read in English (it renders in the reader's language). */
  const callbackText = async (url: URL | string) =>
    (
      await app.request(typeof url === "string" ? url : url.pathname + url.search, {
        headers: { "Accept-Language": "en" },
      })
    ).text();

  beforeEach(async () => {
    setEnv("APP_URL", PUBLIC_APP_URL);
    setEnv("INTEGRATION_OAUTH_CIMD", undefined);
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
  });

  afterEach(() => {
    meta?.provider?.stop();
    meta?.stop();
    restoreSystem?.();
    restoreSystem = undefined;
  });

  it("connects and refreshes with the server's document as client_id, storing no client", async () => {
    await install({ cimd: true, registration: true });
    const document = documentUrl(meta.base);
    const tag = authorizationServerTag(meta.base);

    const authUrl = await begin();
    expect(authUrl.searchParams.get("client_id")).toBe(document);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${CALLBACK}/cimd/${tag}`);
    // The state requires `iss`, as decided from the metadata the client was chosen on.
    const stateRecord = await oauthStateStore.get(authUrl.searchParams.get("state")!);
    expect(stateRecord!.integration).toMatchObject({
      issuer: meta.base,
      issParameterSupported: true,
      redirectTag: `cimd/${tag}`,
    });
    // The document the server would fetch lists exactly that redirect URI.
    const served = await app.request(new URL(document).pathname);
    expect(await served.json()).toMatchObject({
      client_id: document,
      redirect_uris: [`${CALLBACK}/cimd/${tag}`],
    });

    const back = await consent(authUrl);
    expect(back.pathname).toBe(`/api/integrations/callback/cimd/${tag}`);
    expect(await callbackText(back)).not.toContain("error");

    expect(meta.registrations).toBe(0);
    expect(await db.select().from(integrationOauthClients)).toEqual([]);
    const [connection] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, INTEGRATION));
    expect(connection!.clientRef).toBe(document);
    const provider = meta.provider!;
    const exchange = provider.tokenRequests[0]!;
    expect(exchange).toMatchObject({ grantType: "authorization_code", status: 200 });
    expect(exchange.params.client_id).toBe(document);
    expect(exchange.params.client_secret).toBeUndefined();
    expect(exchange.authorization).toBeUndefined();

    // The manifest declares no issuer: refresh finds the token endpoint from the issuer the
    // document's name binds.
    expect((await refresh(connection!)).status).toBe("refreshed");
    expect(provider.tokenRequests[1]).toMatchObject({ grantType: "refresh_token", status: 200 });
    expect(provider.tokenRequests[1]!.params.client_id).toBe(document);
  });

  /** The user's connection, minted by `clientRef` with the refresh token `rt`. */
  async function seedConnection(clientRef: string, rt: string): Promise<string> {
    const saved = await saveIntegrationConnection(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      {
        packageId: INTEGRATION,
        authKey: AUTH_KEY,
        accountId: "account-1",
        credentials: { access_token: "old-at", refresh_token: rt },
        expiresAt: new Date(Date.now() + 60_000),
        actor: { type: "user", id: ctx.user.id },
        clientRef,
      },
    );
    return saved.id;
  }

  /** A DCR client of the metadata server, as an earlier connect registered it. */
  async function seedDcrClient(): Promise<string> {
    const row = await createAutoProvisionedClient(
      { orgId: ctx.orgId },
      INTEGRATION,
      AUTH_KEY,
      {
        clientId: "dcr-old",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
        redirectUri: integrationCallbackUrlFor(meta.base),
      },
      meta.base,
    );
    return row.id;
  }

  async function storedTokens(connectionId: string) {
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId));
    return {
      clientRef: row!.clientRef,
      refreshToken: decryptCredentialsToStringMap(row!.credentialsEncrypted).refresh_token,
    };
  }

  /** Reconnect `connectionId` through the flow `begin` resolves; the callback page's text. */
  const reconnect = async (connectionId: string) =>
    callbackText(await consent(await begin({ connection_id: connectionId })));

  describe("a reconnect keeps a refresh token only through the client it was issued to", () => {
    it("DCR → document, no new token: refused, the DCR token never paired with the document", async () => {
      await install({ cimd: true, registration: true }, { withholdsRefreshToken: true });
      const dcr = await seedDcrClient();
      const id = await seedConnection(dcr, "rt-dcr");
      expect(await reconnect(id)).toContain('"ok":false');
      expect(await storedTokens(id)).toEqual({ clientRef: dcr, refreshToken: "rt-dcr" });
    });

    it("DCR → document, new token: the document's token replaces the DCR one", async () => {
      await install({ cimd: true, registration: true });
      const id = await seedConnection(await seedDcrClient(), "rt-dcr");
      expect(await reconnect(id)).toContain('"ok":true');
      expect(await storedTokens(id)).toEqual({
        clientRef: documentUrl(meta.base),
        refreshToken: meta.provider!.issuedRefreshTokens[0],
      });
    });

    it("same client, token omitted (Google without prompt=consent): the stored token is kept", async () => {
      await install({ cimd: true, registration: true }, { withholdsRefreshToken: true });
      const id = await seedConnection(documentUrl(meta.base), "rt-doc");
      expect(await reconnect(id)).toContain('"ok":true');
      expect(meta.provider!.issuedRefreshTokens).toEqual([]);
      expect(await storedTokens(id)).toEqual({
        clientRef: documentUrl(meta.base),
        refreshToken: "rt-doc",
      });
    });

    it("document → DCR, no new token: refused, the document's token never paired with DCR", async () => {
      await install(
        { cimd: false, registration: true },
        { clientId: "dcr-1", withholdsRefreshToken: true },
      );
      const id = await seedConnection(documentUrl(meta.base), "rt-doc");
      expect(await reconnect(id)).toContain('"ok":false');
      expect(meta.registrations).toBe(1);
      expect(await storedTokens(id)).toEqual({
        clientRef: documentUrl(meta.base),
        refreshToken: "rt-doc",
      });
    });
  });

  it("refuses a response from another server: at the shared callback, without iss, or with its iss", async () => {
    await install({ cimd: true, registration: true });
    const refused = "did not come from the authorization server";

    // Server B returning the code to the shared callback (no tag).
    const first = await consent(await begin());
    expect(await callbackText(`/api/integrations/callback${first.search}`)).toContain(refused);
    // B returning it to A's tag, without `iss` (A advertised it) or with its own.
    const second = await consent(await begin());
    second.searchParams.delete("iss");
    expect(await callbackText(second)).toContain(refused);
    const third = await consent(await begin());
    third.searchParams.set("iss", "https://honest-b.example.com");
    expect(await callbackText(third)).toContain(refused);

    expect(meta.provider!.tokenRequests).toHaveLength(0);
    expect(await db.select().from(integrationConnections)).toEqual([]);
  });

  it("never completes a DCR flow with a response on a document's redirect URI", async () => {
    // A DCR client of a server without `iss` (a system integration's). A response arriving on the
    // document namespace — where a server handed our document would send it — is refused.
    await install(
      { cimd: false, registration: true, iss: false },
      { clientId: "dcr-1", system: true },
    );
    const back = await consent(await begin());
    expect(back.pathname).toBe(`/api/integrations/callback/${authorizationServerTag(meta.base)}`);
    const onDocumentPath = `/api/integrations/callback/cimd/${authorizationServerTag(meta.base)}${back.search}`;
    expect(await callbackText(onDocumentPath)).toContain(
      "did not come from the authorization server",
    );
    expect(meta.provider!.tokenRequests).toHaveLength(0);
    expect(await db.select().from(integrationConnections)).toEqual([]);
  });

  it("binds a DCR client of a server without iss to that server's own redirect URI (#2102)", async () => {
    // Without `iss` (a system integration's server), the redirect URI tells servers apart (RFC
    // 9700 §4.4.2): the shared callback would take a code from any server whose client returns there.
    await install(
      { cimd: false, registration: true, iss: false },
      { clientId: "dcr-1", system: true },
    );
    const tagged = `${CALLBACK}/${authorizationServerTag(meta.base)}`;

    const authUrl = await begin();
    expect(authUrl.searchParams.get("redirect_uri")).toBe(tagged);
    const [client] = await db.select().from(integrationOauthClients);
    expect(client).toMatchObject({ issuer: meta.base, redirectUri: tagged, autoProvisioned: true });
    const back = await consent(authUrl);

    const shared = await callbackText(`/api/integrations/callback${back.search}`);
    expect(shared).toContain("did not come from the authorization server");
    expect(meta.provider!.tokenRequests).toHaveLength(0);

    const genuine = await consent(await begin());
    expect(await callbackText(genuine)).not.toContain("error");
    expect(meta.provider!.tokenRequests).toHaveLength(1);
    expect(meta.registrations).toBe(1);
  });

  it.each([
    ["omits code_challenge_methods_supported", null],
    ["advertises plain only", ["plain"]],
  ] as const)(
    "refuses to connect to an MCP authorization server that %s (#2078)",
    async (_case, pkce) => {
      // MCP 2026-07-28: absent from the metadata, PKCE is unsupported, whatever the manifest says.
      await install(
        { cimd: false, registration: true, iss: false, pkce: pkce && [...pkce] },
        { pkceMethods: ["S256"] },
      );
      const res = await app.request(
        `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
        {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      expect(res.status).toBe(403);
      const refused = (await res.json()) as { code: string; detail: string };
      expect(refused.code).toBe("authorization_server_pkce_unsupported");
      // The manifest changes nothing here: its declaration is not named.
      expect(refused.detail).not.toContain(PKCE_DECLARATION);
      expect(meta.provider!.authorizeRequests).toHaveLength(0);
      // Refused before any client is provisioned upstream or stored.
      expect(meta.registrations).toBe(0);
      expect(await db.select().from(integrationOauthClients)).toEqual([]);
    },
  );

  /** What a manifest declares for a server that supports PKCE without listing it (AFPS §7.3). */
  const PKCE_DECLARATION = `"code_challenge_methods_supported": ["S256"]`;

  /** Connect, then reconnect the connection made, each to the end and with PKCE S256. */
  async function connectsTwiceWithS256(): Promise<void> {
    for (const attempt of [1, 2]) {
      const [made] = await db.select().from(integrationConnections);
      const authUrl = await begin(made ? { connection_id: made.id } : {});
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
      expect(state!.integration!.issuer).toBe(meta.base);
      expect(await callbackText(await consent(authUrl))).not.toContain("error");
      expect(meta.provider!.tokenRequests).toHaveLength(attempt);
    }
    expect(await db.select().from(integrationConnections)).toHaveLength(1);
  }

  const adminClient = {
    method: "client_secret_post",
    clientId: "admin-app",
    clientSecret: "shh",
  } as const;
  const registerAdminClient = () =>
    createIntegrationOAuthClient(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      INTEGRATION,
      AUTH_KEY,
      { clientId: "admin-app", clientSecret: "shh" },
      { governor: SYSTEM_GOVERNOR },
    );

  describe("a pre-registered client of a remote source's declared issuer", () => {
    const preRegistered = { ...adminClient, declaresIssuer: true } as const;

    it("connects without iss, sending S256", async () => {
      await install({ cimd: false, registration: false, iss: false }, preRegistered);
      await registerAdminClient();
      const authUrl = await begin();
      expect(authUrl.searchParams.get("client_id")).toBe("admin-app");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    });

    it.each([[null], [[]], [["plain"]]])(
      "refuses a server that lists no PKCE S256 when the manifest declares %j",
      async (pkceMethods) => {
        const advertise: Advertise = { cimd: false, registration: false };
        await install(advertise, { ...preRegistered, pkceMethods });
        await registerAdminClient();
        expect(await callbackText(await consent(await begin()))).not.toContain("error");
        const [connection] = await db.select().from(integrationConnections);
        const authorized = meta.provider!.authorizeRequests.length;

        advertise.pkce = null;
        clearAllCachesLocally();
        for (const body of [{}, { connection_id: connection!.id }]) {
          const res = await postConnect(body);
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({
            code: "authorization_server_pkce_unsupported",
            detail: expect.stringContaining(PKCE_DECLARATION),
          });
        }
        expect(meta.provider!.authorizeRequests).toHaveLength(authorized);
      },
    );

    it("connects a server that lists no PKCE S256 when the manifest declares it", async () => {
      await install({ cimd: false, registration: false, pkce: null }, preRegistered);
      await registerAdminClient();
      await connectsTwiceWithS256();
    });

    it("refuses the server's missing PKCE S256 before asking for a client to be registered", async () => {
      await install(
        { cimd: false, registration: false, pkce: null },
        { ...preRegistered, pkceMethods: null },
      );
      const res = await postConnect();
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe(
        "authorization_server_pkce_unsupported",
      );
    });

    it("answers a retryable 503 while that server does not answer, then connects", async () => {
      const advertise: Advertise = { cimd: false, registration: false };
      await install(advertise, preRegistered);
      await registerAdminClient();
      clearAllCachesLocally();
      advertise.metadataStatus = 503;
      const res = await postConnect();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "authorization_server_unreachable" });
      delete advertise.metadataStatus;
      expect((await begin()).searchParams.get("client_id")).toBe("admin-app");
    });

    it.each([
      ["is no http(s) URL", "a registered client", "app:authorize", preRegistered],
      ["is no http(s) URL", "a client it provisions itself", "app:authorize", {}],
      ["is missing", "a registered client", null, preRegistered],
    ] as const)(
      "is not ready while the metadata's authorization endpoint %s, with %s",
      async (_fault, _client, authorizationEndpoint, opts) => {
        await install({ cimd: true, registration: false, authorizationEndpoint }, opts);
        if (opts === preRegistered) await registerAdminClient();
        const store = spyOn(oauthStateStore, "set");
        try {
          const res = await postConnect();
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: "connection_not_ready" });
          expect(store).not.toHaveBeenCalled();
        } finally {
          store.mockRestore();
        }
      },
    );

    it("refuses a token endpoint the server's metadata contradicts (AFPS §7.3)", async () => {
      await install(
        { cimd: false, registration: false },
        { ...preRegistered, tokenEndpoint: "https://elsewhere.example.com/token" },
      );
      await registerAdminClient();
      const res = await postConnect();
      expect(res.status).toBe(400);
      expect(((await res.json()) as { detail: string }).detail).toContain("contradicts");
      expect(meta.provider!.authorizeRequests).toHaveLength(0);
    });
  });

  describe("a pre-registered client of a remote source declaring endpoints, no issuer", () => {
    const preRegistered = { ...adminClient, declaresEndpoints: true } as const;
    /** Connect up to the server's answer, sent back to the callback as `iss` says. */
    async function answeredWith(iss: string | null): Promise<string> {
      const back = await consent(await begin());
      if (iss === null) back.searchParams.delete("iss");
      else back.searchParams.set("iss", iss);
      return callbackText(back);
    }

    it.each([["plain"], []])(
      "sends S256 whatever the manifest declares (%p)",
      async (...methods) => {
        await install(
          { cimd: false, registration: false },
          { ...preRegistered, pkceMethods: methods },
        );
        await registerAdminClient();
        const authUrl = await begin();
        expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
        expect(await callbackText(await consent(authUrl))).not.toContain("error");
        expect(meta.provider!.tokenRequests).toHaveLength(1);
      },
    );

    it("binds the flow to the server the MCP server advertises for those endpoints", async () => {
      await install(
        {
          cimd: false,
          registration: false,
          authorizationServers: (own) => ["https://other.example.com", own],
        },
        preRegistered,
      );
      await registerAdminClient();
      for (const iss of ["https://elsewhere.example.com", null]) {
        expect(await answeredWith(iss)).toContain("did not come from the authorization server");
      }
      expect(meta.provider!.tokenRequests).toHaveLength(0);
      expect(await answeredWith(meta.base)).not.toContain("error");
      expect(meta.provider!.tokenRequests).toHaveLength(1);
    });

    it.each([[null], [["plain"]]])(
      "connects that server, bound to it, when its metadata lists %j as PKCE methods",
      async (pkce) => {
        await install(
          { cimd: false, registration: false, pkce },
          { ...preRegistered, pkceMethods: null },
        );
        await registerAdminClient();
        await connectsTwiceWithS256();
        expect(await answeredWith("https://elsewhere.example.com")).toContain(
          "did not come from the authorization server",
        );
      },
    );

    it("takes no server on another origin for that one, whatever endpoints it names", async () => {
      await install(
        { cimd: false, registration: false, copiesProviderEndpoints: true },
        preRegistered,
      );
      await registerAdminClient();
      expect(await answeredWith("https://provider.example.com")).not.toContain("error");
      expect(meta.provider!.tokenRequests).toHaveLength(1);
    });

    it.each([
      ["the server's URL", { declaresEndpoints: true }],
      ["the server's URL, bound to the declared issuer", { declaresIssuer: true }],
      ["the declared resource", { declaresEndpoints: true, resource: "api://mcp-app" }],
    ] as const)("connects by %s when the MCP server never answers", async (_case, declared) => {
      await install(
        { cimd: false, registration: false, silentMcpServer: true },
        { ...adminClient, ...declared },
      );
      await registerAdminClient();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const sped = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 10));
      try {
        const authUrl = await begin();
        expect(authUrl.searchParams.get("resource")).toBe(
          "resource" in declared ? declared.resource : `${meta.base}/mcp`,
        );
        const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
        expect(state!.integration!.issuer).toBe(
          "declaresIssuer" in declared ? meta.base : undefined,
        );
      } finally {
        sped.mockRestore();
      }
      // The deadline covers the whole discovery: the locations after the first are not tried.
      expect(meta.unanswered).toBe(1);
    });

    it("leaves out the scopes only that server lists", async () => {
      await install(
        { cimd: false, registration: false, scopes: ["read", "offline_access"] },
        preRegistered,
      );
      await registerAdminClient();
      expect((await begin()).searchParams.get("scope")).toBe("read");
    });

    it.each([
      [
        "names another token endpoint",
        {},
        { tokenEndpoint: "https://elsewhere.example.com/token" },
      ],
      ["names another authorization endpoint", {}, { authorizationPath: "/elsewhere" }],
      ["does not answer", { metadataStatus: 503 }, {}],
      ["publishes no metadata", { metadataStatus: 404 }, {}],
      ["is not advertised", { noResourceMetadata: true }, {}],
    ] as const)(
      "stays connectable by its declaration when the server %s",
      async (_case, advertise, declared) => {
        await install(
          { cimd: false, registration: false, ...advertise },
          { ...preRegistered, ...declared },
        );
        await registerAdminClient();
        const authUrl = await begin();
        expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
        const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
        expect(state!.integration!.issuer).toBeUndefined();
        expect(state!.integration!.tokenEndpoint).toBe(
          "tokenEndpoint" in declared ? declared.tokenEndpoint : meta.provider!.tokenEndpoint,
        );
      },
    );

    it("sends nobody to a server the client's credentials were not entered for", async () => {
      await install({ cimd: false, registration: false }, preRegistered);
      await registerAdminClient();
      await db
        .update(integrationOauthClients)
        .set({ registeredIssuer: "https://former.example.com" });
      const res = await postConnect();
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("oauth_client_server_changed");
    });
  });

  describe("the RFC 8707 resource of a remote source", () => {
    // Not what the server's URL would give: the fallback drops the trailing slash.
    const published = () => `${meta.base}/mcp/`;
    const admin = { ...adminClient, declaresIssuer: true } as const;

    it("is the published one, on authorize, exchange and refresh", async () => {
      await install({ cimd: false, registration: false, resourcePath: "/mcp/" }, admin);
      await registerAdminClient();
      expect(await callbackText(await consent(await begin()))).not.toContain("error");
      const [connection] = await db.select().from(integrationConnections);
      expect(connection!.oauthResource).toBe(published());
      expect((await refresh(connection!)).status).toBe("refreshed");
      const provider = meta.provider!;
      expect(provider.authorizeRequests[0]!.params.resource).toBe(published());
      expect(provider.tokenRequests.map((r) => [r.grantType, r.params.resource])).toEqual([
        ["authorization_code", published()],
        ["refresh_token", published()],
      ]);
    });

    it.each([
      ["a pre-registered client, declared issuer", admin],
      ["a pre-registered client, declared endpoints", { ...adminClient, declaresEndpoints: true }],
      ["a provisioned client", { declaresIssuer: true, clientId: "dcr-1" }],
    ] as const)("is the manifest's, ahead of the published one: %s", async (_case, client) => {
      await install({ cimd: false, registration: true }, { ...client, resource: "api://mcp-app" });
      if ("clientSecret" in client) await registerAdminClient();
      expect((await begin()).searchParams.get("resource")).toBe("api://mcp-app");
    });

    it.each([
      ["a pre-registered client", admin],
      ["a provisioned client", { declaresIssuer: true, clientId: "dcr-1" }],
    ] as const)("is the server's URL when it publishes none: %s", async (_case, client) => {
      await install(
        { cimd: false, registration: true, noResourceMetadata: true },
        { ...client, path: "/mcp/#tools" },
      );
      if (client === admin) await registerAdminClient();
      expect((await begin()).searchParams.get("resource")).toBe(`${meta.base}/mcp`);
    });
  });

  it("refuses PKCE-less metadata on a CIMD flow too, before any authorize request", async () => {
    await install({ cimd: true, registration: true, pkce: null });
    const res = await postConnect();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe(
      "authorization_server_pkce_unsupported",
    );
    expect(meta.provider!.authorizeRequests).toHaveLength(0);
  });

  it.each([
    [503, 503, "authorization_server_unreachable"],
    [404, 403, "forbidden"],
  ] as const)(
    "metadata answering %i: connect answers %i %s (retryable outage vs invalid metadata)",
    async (metadataStatus, status, code) => {
      await install({ cimd: false, registration: true, iss: false, metadataStatus });
      const res = await postConnect();
      expect(res.status).toBe(status);
      expect(((await res.json()) as { code: string }).code).toBe(code);
      expect(meta.registrations).toBe(0);
    },
  );

  it("requests offline_access once when the MCP authorization server advertises it (#2084)", async () => {
    await install({
      cimd: false,
      registration: true,
      scopes: ["read", "offline_access"],
    });
    const authUrl = await begin();
    expect(authUrl.searchParams.get("scope")).toBe("read offline_access");
    const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
    expect(state!.scopesRequested).toEqual(["read", "offline_access"]);
    expect(meta.registeredScope).toBe("read offline_access");
    const res = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ scopes: ["offline_access"] }),
      },
    );
    const again = new URL(((await res.json()) as { auth_url: string }).auth_url);
    expect(again.searchParams.get("scope")).toBe("read offline_access");
  });

  it("adds no offline_access the MCP authorization server does not advertise", async () => {
    await install({ cimd: false, registration: true, scopes: ["read"] });
    expect((await begin()).searchParams.get("scope")).toBe("read");
    expect(meta.registeredScope).toBe("read");
  });

  it("sends S256 to an MCP authorization server that advertises it beside plain", async () => {
    await install({ cimd: false, registration: true, pkce: ["plain", "S256"] });
    const authUrl = await begin();
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("completes a flow begun before clients were bound: untagged state, shared callback", async () => {
    // A machine client registered on the shared callback, issuer NULL, and a state it started then.
    await install({ cimd: false, registration: true, iss: false }, { clientId: "dcr-1" });
    const [legacy] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        allTeamSpaces: true,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "dcr-1",
        clientSecretEncrypted: "",
        tokenEndpointAuthMethod: "none",
        autoProvisioned: true,
        redirectUri: CALLBACK,
      })
      .returning();
    const { authUrl } = await initiateIntegrationOAuth(oauthStateStore, {
      packageId: INTEGRATION,
      authKey: AUTH_KEY,
      issuer: meta.base,
      clientId: "dcr-1",
      clientRef: legacy!.id,
      scopes: ["read"],
      redirectUri: CALLBACK,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      authorizationServer: { issuer: meta.base, issParameterSupported: false },
    });
    const back = await consent(new URL(authUrl));
    expect(back.pathname).toBe("/api/integrations/callback");
    expect(await callbackText(back)).not.toContain("error");
    expect(meta.provider!.tokenRequests).toHaveLength(1);
  });

  it("refuses a document client bound to another server than the state's (issuer_mismatch)", async () => {
    await install({ cimd: true, registration: true });
    const back = await consent(await begin());
    const state = back.searchParams.get("state")!;
    const record = (await oauthStateStore.get(state))!;
    await oauthStateStore.set(
      state,
      {
        ...record,
        integration: { ...record.integration!, clientRef: documentUrl("https://other.example") },
      },
      600,
    );
    expect(await callbackText(back)).toContain("did not come from the authorization server");
    expect(meta.provider!.tokenRequests).toHaveLength(0);
    expect(await db.select().from(integrationConnections)).toEqual([]);
  });

  it("registers by DCR, not a document, at a server that accepts CIMD without advertising iss", async () => {
    await install({ cimd: true, registration: true, iss: false });
    const { resolved, picked } = await connectClient();
    expect(resolved.metadataDocumentClient).toBeUndefined();
    expect(picked!.clientId).toBe("dcr-1");
    expect(meta.registrations).toBe(1);
  });

  /** An org DCR client bound to the installed server, as an earlier connect left it. */
  async function seedBoundClient(): Promise<string> {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        allTeamSpaces: true,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "dcr-1",
        clientSecretEncrypted: "",
        tokenEndpointAuthMethod: "none",
        autoProvisioned: true,
        issuer: meta.base,
        redirectUri: `${CALLBACK}/${authorizationServerTag(meta.base)}`,
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
  }

  it("answers 503 when one probe is absent (404) and another unavailable (503), then recovers", async () => {
    const advertise: Advertise = {
      cimd: false,
      registration: true,
      metadataStatus: 404,
      oidcStatus: 503,
    };
    await install(advertise, { clientId: "dcr-1" });
    const res = await postConnect();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("authorization_server_unreachable");
    expect(meta.registrations).toBe(0);
    // Not remembered: once the server answers, the next connect registers and redirects.
    delete advertise.metadataStatus;
    delete advertise.oidcStatus;
    expect((await begin()).searchParams.get("client_id")).toBe("dcr-1");
    expect(meta.registrations).toBe(1);
  });

  it("uses no stored client while the server's metadata does not answer (503)", async () => {
    await install({ cimd: false, registration: true, metadataStatus: 503 }, { clientId: "dcr-1" });
    await seedBoundClient();
    const res = await postConnect();
    expect(res.status).toBe(503);
    expect(meta.registrations).toBe(0);
    expect(meta.provider!.authorizeRequests).toHaveLength(0);
  });

  it("connects an integration whose server sends no iss (Canva-like)", async () => {
    await install({ cimd: false, registration: true, iss: false }, { clientId: "dcr-1" });
    const back = await consent(await begin());
    expect(back.searchParams.get("iss")).toBeNull();
    expect(await callbackText(back)).not.toContain("error");
    expect(await db.select().from(integrationConnections)).toHaveLength(1);
  });

  it("refuses an iss naming another server on a flow whose server advertises none", async () => {
    await install({ cimd: false, registration: true, iss: false }, { clientId: "dcr-1" });
    const back = await consent(await begin());
    back.searchParams.set("iss", "https://other.example");
    expect(await callbackText(back)).toContain("did not come from the authorization server");
    expect(meta.provider!.tokenRequests).toHaveLength(0);
    expect(await db.select().from(integrationConnections)).toEqual([]);
  });

  it("replays RFC 9700 §4.4.2.2: honest B answers on hostile A's tag without iss — refused", async () => {
    // A advertises iss, so its flow requires it; B's answer, on A's redirect URI via
    // a client the attacker registered there, carries none. Nothing reaches A's token endpoint.
    await install({ cimd: false, registration: true }, { clientId: "dcr-1" });
    const authUrl = await begin();
    const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
    expect(state!.integration).toMatchObject({ issuer: meta.base, issParameterSupported: true });
    const fromB = await consent(authUrl);
    expect(fromB.pathname).toBe(`/api/integrations/callback/${authorizationServerTag(meta.base)}`);
    fromB.searchParams.delete("iss");
    expect(await callbackText(fromB)).toContain("did not come from the authorization server");
    expect(meta.provider!.tokenRequests).toHaveLength(0);
  });

  it("takes the document over a machine client DCR registered before", async () => {
    await install({ cimd: true, registration: true });
    setEnv("INTEGRATION_OAUTH_CIMD", "off");
    const before = await connectClient();
    expect(meta.registrations).toBe(1);

    setEnv("INTEGRATION_OAUTH_CIMD", "on");
    const { picked } = await connectClient();
    expect(picked).toEqual({
      clientId: documentUrl(meta.base),
      redirectUri: `${CALLBACK}/cimd/${authorizationServerTag(meta.base)}`,
      redirectTag: `cimd/${authorizationServerTag(meta.base)}`,
      clientRef: documentUrl(meta.base),
    });
    // The registered client stays, for the connections that pinned it.
    expect(
      await resolveIntegrationClientById(
        before.picked!.clientRef,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        "none",
      ),
    ).toMatchObject({ clientId: "dcr-1" });
    expect(meta.registrations).toBe(1);
  });

  it("INTEGRATION_OAUTH_CIMD: on (and empty) presents the document, off registers by DCR", async () => {
    await install({ cimd: true, registration: true });
    for (const value of ["on", ""]) {
      setEnv("INTEGRATION_OAUTH_CIMD", value);
      expect((await connectClient()).picked!.clientRef).toBe(documentUrl(meta.base));
    }
    expect(meta.registrations).toBe(0);
    setEnv("INTEGRATION_OAUTH_CIMD", "off");
    const { resolved, picked } = await connectClient();
    expect(resolved.metadataDocumentClient).toBeUndefined();
    expect(picked!.clientId).toBe("dcr-1");
    // The switch governs new registrations. An issuer may still fetch an earlier client's document.
    const existing = await app.request(`/oauth/client-metadata/${documentName(meta.base)}`);
    expect(existing.status).toBe(200);
    expect(await existing.json()).toMatchObject({ client_id: documentUrl(meta.base) });
    expect(meta.registrations).toBe(1);
  });

  it("registers by DCR when the server does not advertise CIMD", async () => {
    await install({ cimd: false, registration: true });
    const { resolved, picked } = await connectClient();
    expect(resolved.metadataDocumentClient).toBeUndefined();
    const rows = await db.select().from(integrationOauthClients);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ clientId: "dcr-1", autoProvisioned: true });
    expect(picked!.clientRef).toBe(rows[0]!.id);
  });

  it("registers by DCR on an instance no server can fetch a document from, even if advertised", async () => {
    await install({ cimd: true, registration: true });
    const used: Array<string | undefined> = [];
    for (const appUrl of ["http://localhost:3000", "https://localhost:3000", "https://10.0.0.5"]) {
      setEnv("APP_URL", appUrl);
      const { resolved, picked } = await connectClient();
      expect(resolved.metadataDocumentClient).toBeUndefined();
      used.push(resolved.provisionedClient?.id, picked?.clientRef);
    }
    expect(meta.registrations).toBe(1);
    // Every connect after the first reuses the client the first one registered.
    const rows = await db.select().from(integrationOauthClients);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ clientId: "dcr-1", autoProvisioned: true });
    expect(used).toEqual(Array(6).fill(rows[0]!.id));
  });

  it("says why when the server accepts only documents and the instance presents none", async () => {
    await install({ cimd: true, registration: false });
    setEnv("APP_URL", "http://localhost:3000");
    const refusal = await connectClient().catch((err: unknown) => err);
    expect(refusal).toMatchObject({ status: 403 });
    expect((refusal as Error).message).toContain("public https APP_URL");
    expect((refusal as Error).message).toContain("INTEGRATION_OAUTH_CIMD");
    // A client may be registered only once the manifest stops declaring a public one.
    expect((refusal as Error).message).toContain("token_endpoint_auth_method 'client_secret_post'");
    expect(await db.select().from(integrationOauthClients)).toEqual([]);
  });

  // The platform's per-server callbacks: a metadata document's, and a per-connection DCR client's.
  const RESERVED = {
    document: `${CALLBACK}/cimd/${authorizationServerTag("https://honest-b.example.com")}`,
    "per-server DCR": `${CALLBACK}/${authorizationServerTag("https://honest-x.example.com")}`,
  };

  it.each(Object.entries(RESERVED))(
    "refuses an administrator's client redirect_uri on a %s callback",
    async (_kind, reserved) => {
      await install(
        { cimd: true, registration: true },
        { method: "client_secret_post", clientId: "admin-app", clientSecret: "shh" },
      );
      const send = (method: string, path: string, headers: Record<string, string>, body: unknown) =>
        app.request(path, {
          method,
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const body = { client_id: "admin-app", client_secret: "shh", redirect_uri: reserved };
      // Both a home-only client and a whole-org one.
      for (const access of [undefined, { all_team_spaces: true, space_ids: [] }]) {
        const res = await send(
          "POST",
          `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/oauth-clients`,
          authHeaders(ctx),
          { ...body, ...(access ? { access } : {}) },
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe("redirect_uri_reserved");
      }
      expect(await db.select().from(integrationOauthClients)).toEqual([]);

      // Update: a client registered without the URI cannot be moved into the namespace either.
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const admin = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "admin-app",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const patched = await send(
        "PATCH",
        `/api/integrations/${INTEGRATION}/oauth-clients/${admin.id}`,
        authHeaders(ctx),
        { redirect_uri: reserved },
      );
      expect(patched.status).toBe(400);
      expect(((await patched.json()) as { code: string }).code).toBe("redirect_uri_reserved");
      // The shared callback stays registrable.
      const shared = await send(
        "PATCH",
        `/api/integrations/${INTEGRATION}/oauth-clients/${admin.id}`,
        authHeaders(ctx),
        { redirect_uri: CALLBACK },
      );
      expect(shared.status).toBe(200);
    },
  );

  it.each(Object.entries(RESERVED))(
    "refuses to connect through a stored client on a %s callback (rows written before)",
    async (_kind, reserved) => {
      // The insider scenario: an admin client on the callback of an honest server (a CIMD server B,
      // a per-connection DCR server X without iss) would put that server's tag in a state requiring
      // nothing of it. Written straight to the table, as before the write guard existed; connect
      // refuses it before any redirect.
      await install(
        { cimd: true, registration: true },
        { method: "client_secret_post", clientId: "admin-app", clientSecret: "shh" },
      );
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const admin = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "admin-app",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      await db
        .update(integrationOauthClients)
        .set({ redirectUri: reserved })
        .where(eq(integrationOauthClients.id, admin.id));
      const res = await app.request(
        `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
        {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { detail: string }).detail).toContain(
        "reserved for the platform's per-server callbacks",
      );
      expect(meta.provider!.authorizeRequests).toHaveLength(0);
    },
  );

  it("never takes a leftover per-server DCR row as a classic flow's client", async () => {
    // A version that chose its server per connection left the org a DCR row for server X (its
    // redirect URI X's tag); the current version is classic (fixed server). That row must be
    // neither connected through, nor listed, nor made default: its tag would ride with this
    // flow's token endpoint.
    await install(
      { cimd: true, registration: true },
      { method: "client_secret_post", clientId: "admin-app", clientSecret: "shh" },
    );
    const [leftover] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        allTeamSpaces: true,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "dcr-x",
        clientSecretEncrypted: "",
        tokenEndpointAuthMethod: "none",
        autoProvisioned: true,
        issuer: "https://honest-x.example.com",
        redirectUri: `${CALLBACK}/${authorizationServerTag("https://honest-x.example.com")}`,
      })
      .returning({ id: integrationOauthClients.id });

    const begin = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(begin.status).toBe(409);
    expect(meta.provider!.authorizeRequests).toHaveLength(0);

    // Listed for display and deletion — marked, never the default.
    const clientsOf = async () => {
      const res = await app.request(`/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/clients`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        data: Array<Record<string, unknown>>;
        default: { client_ref: string; inherited: boolean } | null;
      };
    };
    expect(await clientsOf()).toMatchObject({
      data: [{ client_ref: leftover!.id, auto_provisioned: true }],
      default: null,
    });
    // The auth is not connectable through it.
    const detail = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    const auths = ((await detail.json()) as { auths: Array<Record<string, unknown>> }).auths;
    expect(auths.find((a) => a.auth_key === AUTH_KEY)).toMatchObject({
      has_oauth_client: false,
      client_auto_provisioned: false,
    });
    const setDefault = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/default-client`,
      {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_ref: leftover!.id }),
      },
    );
    expect(setDefault.status).toBe(400);

    // A manual whole-org client registered now is the effective default, never the leftover.
    const created = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/oauth-clients`,
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "admin-app",
          client_secret: "shh",
          access: { all_team_spaces: true, space_ids: [] },
        }),
      },
    );
    expect(created.status).toBe(201);
    const adminApp = ((await created.json()) as { id: string }).id;
    const after = await clientsOf();
    // The first whole-org client becomes the org default, which the space it was created in inherits.
    expect(after.default).toEqual({ client_ref: adminApp, inherited: true });
    const [stored] = await db
      .select({ isDefault: integrationOauthClients.isDefault })
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, adminApp));
    expect(stored?.isDefault).toBe(true);

    // And the leftover can be deleted.
    const removed = await app.request(
      `/api/integrations/${INTEGRATION}/oauth-clients/${leftover!.id}`,
      { method: "DELETE", headers: authHeaders(ctx) },
    );
    expect(removed.status).toBeLessThan(300);
    expect((await clientsOf()).data.map((c) => c.client_id)).toEqual(["admin-app"]);
  });

  it("binds a per-server DCR row's redirect URI to the flow's own server", async () => {
    // Reached directly (the tiers no longer hand such a row to a classic flow): a tagged row on a
    // classic auth, or on a per-connection auth whose flow resolved another server, is refused.
    const tagX = authorizationServerTag("https://honest-x.example.com");
    const row = {
      id: "00000000-0000-4000-8000-000000000001",
      integrationHomeSpaceId: ctx.defaultSpaceId,
      access: { allTeamSpaces: true, spaceIds: [] },
      integration_package_id: INTEGRATION,
      auth_key: AUTH_KEY,
      client_id: "dcr-x",
      client_id_fingerprint: null,
      last_refresh_error: null,
      last_refresh_error_at: null,
      clientSecret: "",
      has_client_secret: false,
      token_endpoint_auth_method: "none",
      redirect_uri: `${CALLBACK}/${tagX}`,
      isDefault: true,
      defaultEnforced: false,
      autoProvisioned: true,
      issuer: "https://honest-x.example.com",
      secretKeyUnavailable: false,
      system_client_ref: null,
      registeredAt: null,
      systemClientUnavailable: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const auths = (issuer: string) =>
      ({ type: "oauth2", issuer, token_endpoint_auth_method: "none" }) as AfpsManifestAuth;
    const manifestOf = (auth: AfpsManifestAuth) =>
      ({
        type: "integration",
        name: INTEGRATION,
        source: { kind: "none" },
        auths: { [AUTH_KEY]: auth },
      }) as unknown as IntegrationManifest;
    const pick = (auth: AfpsManifestAuth, flowIssuer: string) =>
      resolveConnectClient(INTEGRATION, AUTH_KEY, manifestOf(auth), auth, {
        spaceDefault: null,
        provisionedClient: row,
        authorizationServer: { issuer: flowIssuer, issParameterSupported: false },
      } as Parameters<typeof resolveConnectClient>[4]);

    const fixed = auths("https://fixed-h.example.com");
    expect(() => pick(fixed, "https://fixed-h.example.com")).toThrow(
      expect.objectContaining({ code: "oauth_client_redirect_mismatch", status: 403 }),
    );
    const perConnection = auths("{$variable.base_url}");
    expect(() => pick(perConnection, "https://other-y.example.com")).toThrow(
      expect.objectContaining({ code: "oauth_client_redirect_mismatch" }),
    );
    expect(pick(perConnection, "https://honest-x.example.com")).toMatchObject({
      clientId: "dcr-x",
      redirectTag: tagX,
    });
  });

  it("keeps an administrator's client on an auth that is not auto-provisioned", async () => {
    await install(
      { cimd: true, registration: true },
      { method: "client_secret_post", clientId: "admin-app", clientSecret: "shh" },
    );
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const admin = await createIntegrationOAuthClient(
      scope,
      INTEGRATION,
      AUTH_KEY,
      {
        clientId: "admin-app",
        clientSecret: "shh",
      },
      { governor: SYSTEM_GOVERNOR },
    );
    const { resolved, picked } = await connectClient();
    expect(resolved.metadataDocumentClient).toBeUndefined();
    expect(picked!.clientRef).toBe(admin.id);
    expect(meta.registrations).toBe(0);
  });
});

describe("a metadata-document client_ref resolves without a row", () => {
  beforeEach(() => setEnv("APP_URL", PUBLIC_APP_URL));

  it("binds the document to the server its name encodes", async () => {
    const issuer = "https://gitlab.example.org";
    expect(
      await resolveIntegrationClientById(
        documentUrl(issuer),
        { orgId: "org_unused" },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      ),
    ).toEqual({
      clientId: documentUrl(issuer),
      clientSecret: "",
      tokenEndpointAuthMethod: "none",
      issuer,
    });
  });

  it("resolves no document of another origin (an APP_URL the instance moved away from)", async () => {
    expect(
      await resolveIntegrationClientById(
        documentUrl("https://gitlab.example.org", "https://old.example.com"),
        { orgId: "org_unused" },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      ),
    ).toBeNull();
  });
});
