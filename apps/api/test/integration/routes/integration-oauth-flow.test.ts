// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end OAuth2 connect flow, driven through the platform's own routes
 * against a CONFORMANT authorization server (`helpers/strict-authorization-server`).
 *
 * Until this suite existed, no test walked the nominal path at all: the
 * callback tests cover only its failure branches (missing params, `?error=`,
 * forged state, XSS in `?error`), and the one mock IdP in the repo answered
 * `200` with a token for any request. A token exchange that sent a malformed
 * client credential therefore passed every test in CI and failed at a
 * customer's consent screen — which is how the Dropbox integration shipped
 * unconnectable.
 *
 * Each case here runs: register client → POST /connect/oauth2 → follow the
 * authorize URL as a browser would → GET /callback with the returned code →
 * assert the persisted connection (or the refusal) → refresh it. The provider
 * refuses non-conformant requests with the RFC's own error codes, so what is
 * asserted is the platform's wire behaviour, not a mock's recorded bytes.
 */

import { readCredentialRevision } from "../../helpers/refresh-fixtures.ts";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedOAuthClient,
  seedPackage,
  seedPublishedVersion,
  WHOLE_ORG_ACCESS,
} from "../../helpers/seed.ts";
import { apiIntegrationManifest, httpHeaderDelivery } from "../../helpers/integration-manifests.ts";
import {
  createStrictAuthorizationServer,
  allowLoopbackOAuthEgress,
  type StrictAuthorizationServer,
  type StrictAuthorizationServerOptions,
} from "../../helpers/strict-authorization-server.ts";
import {
  auditEvents,
  packages,
  packageDistTags,
  spacePackages,
  integrationConnections,
  integrationOauthClients,
} from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { decryptCredentialsToStringMap } from "@appstrate/connect";
import { refreshConnectionCredential } from "../../../src/services/integration-token-refresh.ts";
import { readIntegrationAuth } from "../../../src/services/integration-connections.ts";
import { setOrgDefaultClientEnforcement } from "../../../src/services/oauth-clients.ts";
import { oauthStateStore } from "../../../src/services/connect/oauth-state-store.ts";
import { getCache } from "../../../src/infra/index.ts";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();
const INTEGRATION = "@myorg/probe";
const AUTH_KEY = "primary";
const SCOPES = ["files.read"];

let restoreEgress: () => void;

beforeAll(() => {
  // Loopback egress is fail-closed for secret-bearing OAuth requests; the
  // operator opt-in is the supported way to reach an IdP on a private address.
  restoreEgress = allowLoopbackOAuthEgress();
});

afterAll(() => restoreEgress());

/**
 * Install the probe integration whose manifest points at `provider`, and
 * register the OAuth client the admin would have registered.
 */
async function setup(
  ctx: TestContext,
  provider: StrictAuthorizationServer,
  manifest: {
    tokenEndpointAuthMethod: "client_secret_post" | "client_secret_basic" | "none";
    authorizationParams?: Record<string, string>;
    refreshTokenIssuance?: "default" | "not_supported";
    resource?: string;
    requiredIdentityClaims?: string[];
    /** The declared `code_challenge_methods_supported` (default `["S256"]`; `null` omits it). */
    pkceMethods?: string[] | null;
  },
  client: { clientId: string; clientSecret: string },
  /** `org`: the client reaches every space of the org, not its home alone. */
  reach: "home" | "org" = "home",
): Promise<void> {
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: apiIntegrationManifest({
      name: INTEGRATION,
      auths: {
        [AUTH_KEY]: {
          type: "oauth2",
          authorizationEndpoint: provider.authorizationEndpoint,
          tokenEndpoint: provider.tokenEndpoint,
          requiredScopes: SCOPES,
          tokenEndpointAuthMethod: manifest.tokenEndpointAuthMethod,
          ...(manifest.pkceMethods === null
            ? {}
            : { codeChallengeMethodsSupported: manifest.pkceMethods ?? ["S256"] }),
          ...(manifest.authorizationParams
            ? { authorizationParams: manifest.authorizationParams }
            : {}),
          ...(manifest.refreshTokenIssuance
            ? { refreshTokenIssuance: manifest.refreshTokenIssuance }
            : {}),
          ...(manifest.resource ? { resource: manifest.resource } : {}),
          ...(manifest.requiredIdentityClaims
            ? { requiredIdentityClaims: manifest.requiredIdentityClaims }
            : {}),
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "access_token",
          }),
        },
      },
    }),
  });
  await db
    .insert(spacePackages)
    .values({ enabled: true, spaceId: ctx.defaultSpaceId, packageId: INTEGRATION });

  // A secret-less registration must DECLARE itself public: the route refuses a
  // missing/blank `client_secret` under any other method rather than inferring
  // "public" from the absence, which is what the admin form's checkbox sends.
  const res = await app.request(
    `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/oauth-clients`,
    {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: client.clientId,
        ...(client.clientSecret === ""
          ? { token_endpoint_auth_method: "none" }
          : { client_secret: client.clientSecret }),
        ...(reach === "org" ? { access: { all_team_spaces: true, space_ids: [] } } : {}),
      }),
    },
  );
  expect(res.status).toBeLessThan(300);
}

/** Kick the OAuth flow off and return the authorize URL the SPA would open. */
async function beginConnect(
  ctx: TestContext,
  body: { connection_id?: string; scopes?: string[] } = {},
): Promise<string> {
  const res = await app.request(
    `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
    {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  expect(res.status).toBe(200);
  const json = (await res.json()) as { auth_url: string };
  return json.auth_url;
}

/**
 * Play the consent step the way a browser does: GET the authorize URL, read
 * the 302 the provider answers, and hand its `code`/`state` to the platform's
 * public callback. Returns the callback's HTML.
 */
async function consentAndCallback(authUrl: string): Promise<string> {
  // Plain fetch — this hop is the user's browser talking to the IdP, not
  // platform egress.
  const consent = await fetch(authUrl, { redirect: "manual" });
  expect(consent.status).toBe(302);
  const location = new URL(consent.headers.get("Location")!);
  const code = location.searchParams.get("code");
  const state = location.searchParams.get("state");
  expect(code).toBeTruthy();
  expect(state).toBeTruthy();
  const res = await app.request(
    `/api/integrations/callback?code=${encodeURIComponent(code!)}&state=${encodeURIComponent(state!)}`,
    { headers: { "Accept-Language": "en" } },
  );
  expect(res.status).toBe(200);
  return res.text();
}

/** The completion message the callback page posts to the surface that opened it. */
function completionOf(html: string): Record<string, unknown> {
  const literal = /var detail = (.*);\n/.exec(html);
  expect(literal).not.toBeNull();
  return JSON.parse(literal![1]!) as Record<string, unknown>;
}

/**
 * Refresh the connection the way the live resolvers do after an upstream 401: resolve the pinned
 * minting client from the DB, build the refresh context off the manifest, then POST the
 * `refresh_token` grant. Exercises the same client/auth-method resolution the initial exchange
 * used.
 */
async function refresh(ctx: TestContext, connectionId: string): Promise<void> {
  expect((await refreshOutcome(ctx, connectionId)).status).toBe("refreshed");
}

/** `pinned`: what another version of the manifest, the one a run pinned, declares of the auth. */
async function refreshOutcome(
  ctx: TestContext,
  connectionId: string,
  pinned: Partial<AfpsManifestAuth> = {},
) {
  const row = (
    await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId))
      .limit(1)
  )[0]!;
  const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
  const { manifest, auth } = await readIntegrationAuth(scope, INTEGRATION, AUTH_KEY);
  return refreshConnectionCredential({
    connection: { ...row, credentialRevision: (await readCredentialRevision(connectionId))! },
    integrationId: INTEGRATION,
    manifest: manifest as IntegrationManifest,
    authDef: { ...auth, ...pinned } as AfpsManifestAuth,
    trigger: {
      kind: "rejected",
      revision: null,
      reach: { spaceId: scope.spaceId, actor: { type: "user", id: ctx.user.id } },
    },
  });
}

/** The single connection row, or null. */
async function storedConnection() {
  const rows = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.integrationId, INTEGRATION));
  return rows[0] ?? null;
}

describe("integration OAuth2 flow (conformant provider)", () => {
  let ctx: TestContext;
  let provider: StrictAuthorizationServer;

  const startProvider = (options: StrictAuthorizationServerOptions): StrictAuthorizationServer => {
    provider = createStrictAuthorizationServer({ subject: "account-1", ...options });
    return provider;
  };

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
  });

  afterEach(() => provider?.stop());

  // ─── The nominal path, per client-authentication method ────────────────

  it("connects and refreshes with client_secret_post", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      // Inside `OAUTH_REFRESH_LEAD_MS` (5 min) on arrival, so the refresh path
      // runs its real proactive-renewal predicate rather than being handed a
      // backdated `expires_at`.
      expiresIn: 60,
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));

    const connection = await storedConnection();
    expect(connection).not.toBeNull();
    const credentials = decryptCredentialsToStringMap(connection!.credentialsEncrypted);
    expect(credentials.access_token).toBe(provider.issuedAccessTokens[0]);
    expect(credentials.refresh_token).toBe(provider.issuedRefreshTokens[0]);
    // The provider accepted the exchange — no `invalid_client` anywhere.
    expect(provider.tokenRequests.every((r) => r.status === 200)).toBe(true);

    await refresh(ctx, connection!.id);
    // The provider minted a second access token off the `refresh_token` grant,
    // and the platform persisted it.
    expect(provider.tokenRequests.map((r) => r.grantType)).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(provider.issuedAccessTokens).toHaveLength(2);
    const refreshed = await storedConnection();
    expect(decryptCredentialsToStringMap(refreshed!.credentialsEncrypted).access_token).toBe(
      provider.issuedAccessTokens[1]!,
    );
  });

  // A draft changes with no version minted: once a version exists, the code, the verifier and
  // the client secret go where that version says.
  it("reads a published integration's endpoints from its latest version, not its draft", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await seedPublishedVersion(INTEGRATION, "1.0.0");

    const other = createStrictAuthorizationServer({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    try {
      const [pkg] = await db.select().from(packages).where(eq(packages.id, INTEGRATION)).limit(1);
      const draft = structuredClone(pkg!.draftManifest) as {
        auths: Record<string, Record<string, unknown>>;
      };
      draft.auths[AUTH_KEY]!.authorization_endpoint = other.authorizationEndpoint;
      draft.auths[AUTH_KEY]!.token_endpoint = other.tokenEndpoint;
      await db.update(packages).set({ draftManifest: draft }).where(eq(packages.id, INTEGRATION));

      const authUrl = await beginConnect(ctx);
      expect(authUrl.startsWith(provider.authorizationEndpoint)).toBe(true);
      await consentAndCallback(authUrl);

      expect(provider.tokenRequests.map((r) => r.status)).toEqual([200]);
      expect(other.authorizeRequests).toHaveLength(0);
      expect(other.tokenRequests).toHaveLength(0);
      expect(await storedConnection()).not.toBeNull();
    } finally {
      other.stop();
    }
  });

  it("answers 404 for an auth only the draft of a published integration declares", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await seedPublishedVersion(INTEGRATION, "1.0.0");
    const [pkg] = await db.select().from(packages).where(eq(packages.id, INTEGRATION)).limit(1);
    const draft = structuredClone(pkg!.draftManifest) as {
      auths: Record<string, Record<string, unknown>>;
    };
    draft.auths.added = draft.auths[AUTH_KEY]!;
    await db.update(packages).set({ draftManifest: draft }).where(eq(packages.id, INTEGRATION));

    const res = await app.request(`/api/integrations/${INTEGRATION}/auths/added/connect/oauth2`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);

    // What the space is shown as connectable is read from the same manifest.
    const detail = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    expect(detail.status).toBe(200);
    const { auths } = (await detail.json()) as { auths: Array<{ auth_key: string }> };
    expect(auths.map((a) => a.auth_key)).toEqual([AUTH_KEY]);
  });

  it("names the cause when the published versions leave nothing to connect through", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await seedPublishedVersion(INTEGRATION, "1.0.0");
    await db.delete(packageDistTags).where(eq(packageDistTags.packageId, INTEGRATION));

    const res = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { detail: string }).detail).toContain(
      "no usable published version",
    );
  });

  it("sends the RFC 8707 resource on authorize, code exchange and refresh (AFPS §8.6)", async () => {
    const resource = "https://api.probe.example/v1";
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", resource },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));
    const connection = await storedConnection();
    expect(connection!.oauthResource).toBe(resource);

    await refresh(ctx, connection!.id);
    expect(provider.authorizeRequests[0]!.params.resource).toBe(resource);
    expect(provider.tokenRequests.map((r) => [r.grantType, r.params.resource])).toEqual([
      ["authorization_code", resource],
      ["refresh_token", resource],
    ]);
    // The refresh write-back keeps the resource the next refresh sends.
    expect((await storedConnection())!.oauthResource).toBe(resource);
  });

  it("sends no resource on refresh when none was sent on the connect", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));
    const connection = await storedConnection();
    expect(connection!.oauthResource).toBeNull();

    await refresh(ctx, connection!.id);
    expect(provider.tokenRequests.map((r) => "resource" in r.params)).toEqual([false, false]);
  });

  it("connects with client_secret_basic", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_basic"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_basic" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));

    const connection = await storedConnection();
    expect(connection).not.toBeNull();
    expect(provider.tokenRequests[0]!.authorization).toMatch(/^Basic /);
    expect(provider.tokenRequests[0]!.params.client_secret).toBeUndefined();

    // The callback is session-less: the principal comes from the signed state.
    const trail = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, connection!.id));
    expect(trail.map((r) => [r.action, r.actorType, r.actorId, r.orgId, r.spaceId])).toEqual([
      ["integration.connection.created", "user", ctx.user.id, ctx.orgId, ctx.defaultSpaceId],
    ]);
    // The trail names the OAuth client the credential was minted through.
    expect(connection!.clientRef).toBeString();
    expect(trail[0]!.after).toMatchObject({
      scopesRequested: SCOPES,
      scopesGranted: SCOPES,
      clientRef: connection!.clientRef,
    });
    expect(JSON.stringify(trail)).not.toContain(provider.issuedAccessTokens[0]!);
  });

  it("reports the scopes a partial consent left out, to the waiting surface and the audit", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      declinedScopes: ["files.write"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );

    const html = await consentAndCallback(await beginConnect(ctx, { scopes: ["files.write"] }));

    // The connection exists, narrower than asked.
    const connection = await storedConnection();
    expect(connection!.scopesGranted).toEqual(SCOPES);
    expect(completionOf(html)).toMatchObject({ ok: true, scopesDenied: ["files.write"] });
    expect(html).toContain("files.write");
    const trail = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, connection!.id))
      .orderBy(auditEvents.id);
    expect(trail.map((r) => [r.action, r.after])).toEqual([
      ["integration.connection.created", expect.objectContaining({ scopesGranted: SCOPES })],
      [
        "integration.connection.scopes_denied",
        { scopesRequested: ["files.read", "files.write"], scopesDenied: ["files.write"] },
      ],
    ]);
  });

  it("reports no denied scope on a full consent", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );

    const html = await consentAndCallback(await beginConnect(ctx));

    expect(completionOf(html)).toEqual(expect.objectContaining({ ok: true }));
    expect(completionOf(html)).not.toHaveProperty("scopesDenied");
  });

  it("reports the scopes the provider added, beside those it left out", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      declinedScopes: ["files.write"],
      addedScopes: ["mail.readwrite"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );

    const html = await consentAndCallback(await beginConnect(ctx, { scopes: ["files.write"] }));

    expect(completionOf(html)).toMatchObject({
      ok: true,
      scopesDenied: ["files.write"],
      scopesUnrequested: ["mail.readwrite"],
    });
    expect(html).toContain("not granted: files.write.");
    expect(html).toContain("without being requested: mail.readwrite.");
    expect(html).toContain("}, 5000);");

    // A reconnect asks for what the connection holds, so it is no longer news.
    const connection = await storedConnection();
    const again = await consentAndCallback(
      await beginConnect(ctx, { connection_id: connection!.id }),
    );
    expect(completionOf(again)).toMatchObject({ ok: true });
    expect(completionOf(again)).not.toHaveProperty("scopesUnrequested");
    const trail = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.connection.reconnected"));
    expect(trail[0]!.after).toMatchObject({
      scopesRequested: ["files.read", "mail.readwrite"],
    });
  });

  it("reports no identity scope the provider echoes unasked", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      addedScopes: ["openid", "profile", "email"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );

    const html = await consentAndCallback(await beginConnect(ctx));

    expect((await storedConnection())!.scopesGranted).toContain("profile");
    expect(completionOf(html)).not.toHaveProperty("scopesUnrequested");
    expect(html).toContain("}, 300);");
  });

  it("a classic integration with static endpoints and no metadata still connects with S256", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", pkceMethods: null },
      { clientId: "cid", clientSecret: "shh" },
    );
    const authUrl = new URL(await beginConnect(ctx));
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(completionOf(await consentAndCallback(authUrl.toString()))).toMatchObject({ ok: true });
  });

  it.each([
    [["plain"], "plain"],
    [[], null],
  ])("a classic integration keeps the PKCE methods it declares: %p", async (pkceMethods, sent) => {
    startProvider({ clientId: "cid", clientSecret: "shh" });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", pkceMethods },
      { clientId: "cid", clientSecret: "shh" },
    );
    const authUrl = new URL(await beginConnect(ctx));
    expect(authUrl.searchParams.get("code_challenge_method")).toBe(sent);
    expect(authUrl.searchParams.has("resource")).toBe(false);
  });

  it("never reports offline_access as denied: the server decides on refresh tokens", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      declinedScopes: ["offline_access"],
      offlineParam: { name: "access_type", value: "offline" },
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", refreshTokenIssuance: "not_supported" },
      { clientId: "cid", clientSecret: "shh" },
    );

    const html = await consentAndCallback(await beginConnect(ctx, { scopes: ["offline_access"] }));

    const connection = await storedConnection();
    expect(connection!.scopesGranted).toEqual(SCOPES);
    expect(completionOf(html)).not.toHaveProperty("scopesDenied");
    expect(html).not.toContain("non accordées");
    const trail = await db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, connection!.id));
    expect(trail.map((r) => r.action)).not.toContain("integration.connection.scopes_denied");
  });

  // #1871: scopes added in place reach every agent bound to the connection.
  it("audits the scopes a reconnect adds, before and after", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));
    const connection = await storedConnection();
    expect(connection!.scopesGranted).toEqual(SCOPES);

    // The control: a reconnect that changes no scope records none.
    await consentAndCallback(await beginConnect(ctx, { connection_id: connection!.id }));
    await consentAndCallback(
      await beginConnect(ctx, { connection_id: connection!.id, scopes: ["files.write"] }),
    );

    const rows = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, INTEGRATION));
    expect(rows.map((r) => r.id)).toEqual([connection!.id]);
    expect([...rows[0]!.scopesGranted].sort()).toEqual(["files.read", "files.write"]);

    const trail = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, connection!.id))
      .orderBy(auditEvents.id);
    expect(trail.map((r) => [r.action, r.actorType, r.actorId, r.spaceId])).toEqual([
      ["integration.connection.created", "user", ctx.user.id, ctx.defaultSpaceId],
      ["integration.connection.reconnected", "user", ctx.user.id, ctx.defaultSpaceId],
      ["integration.connection.reconnected", "user", ctx.user.id, ctx.defaultSpaceId],
    ]);
    const [, unchanged, widened] = trail;
    // The control carries no scopes; the widening carries them before and after.
    expect(unchanged!.before).toBeNull();
    expect(unchanged!.after).not.toHaveProperty("scopesGranted");
    expect(unchanged!.after).toMatchObject({
      clientRef: connection!.clientRef,
      scopesRequested: ["files.read"],
    });
    expect(widened!.before).toEqual({ scopesGranted: ["files.read"] });
    expect(widened!.after).toMatchObject({
      packageId: INTEGRATION,
      authKey: AUTH_KEY,
      scopesRequested: ["files.read", "files.write"],
      scopesGranted: ["files.read", "files.write"],
    });
  });

  it("keeps the client secret out of the stored state and resolves a whole-org client at callback", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "org-secret",
      acceptedAuthMethods: ["client_secret_basic"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_basic" },
      { clientId: "cid", clientSecret: "org-secret" },
      "org",
    );
    const authUrl = await beginConnect(ctx);
    const state = new URL(authUrl).searchParams.get("state")!;
    const stored = await (await getCache()).get(`oauth-state:${state}`);
    expect(stored).toContain(state);
    expect(stored).not.toContain("org-secret");

    await consentAndCallback(authUrl);
    expect(await storedConnection()).not.toBeNull();
    expect(provider.tokenRequests[0]!.status).toBe(200);
  });

  it("stores nothing when the org enforces another client while the flow is in flight", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    // Started through the home's own client, before the organization has a default to enforce.
    const authUrl = await beginConnect(ctx);
    await seedOAuthClient({
      orgId: ctx.orgId,
      access: WHOLE_ORG_ACCESS,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      clientId: "org-approved",
      isDefault: true,
    });
    await setOrgDefaultClientEnforcement(
      { orgId: ctx.orgId },
      INTEGRATION,
      AUTH_KEY,
      true,
      new Set([ctx.defaultSpaceId]),
    );

    const html = await consentAndCallback(authUrl);
    expect(await storedConnection()).toBeNull();
    expect(html).toContain("window.close");
  });

  it("scopes to its space a connection an API key began, through a whole-org client, and never widens it", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "org-secret",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "org-secret" },
      "org",
    );
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:connect"],
    });
    const res = await app.request(
      `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(res.status).toBe(200);
    await consentAndCallback(((await res.json()) as { auth_url: string }).auth_url);
    expect(await storedConnection()).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      originSpaceId: null,
      userId: ctx.user.id,
    });

    // The owner's session reconnecting that row through the same client renews it where it is.
    const scoped = (await storedConnection())!;
    await consentAndCallback(await beginConnect(ctx, { connection_id: scoped.id }));
    expect(await storedConnection()).toMatchObject({
      id: scoped.id,
      spaceId: ctx.defaultSpaceId,
      originSpaceId: null,
    });
    const widened = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, scoped.id));
    expect(widened.map((audit) => audit.action).sort()).toEqual([
      "integration.connection.created",
      "integration.connection.reconnected",
    ]);

    // Control: the owner's session, through the same client, connects for the whole org.
    await db.delete(integrationConnections);
    await consentAndCallback(await beginConnect(ctx));
    expect(await storedConnection()).toMatchObject({
      spaceId: null,
      originSpaceId: ctx.defaultSpaceId,
    });
  });

  it("connects with a manifest-declared public client (none)", async () => {
    startProvider({ clientId: "cid", acceptedAuthMethods: ["none"] });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "none" },
      { clientId: "cid", clientSecret: "" },
    );
    await consentAndCallback(await beginConnect(ctx));

    expect(await storedConnection()).not.toBeNull();
    expect(provider.tokenRequests[0]!.params.client_id).toBe("cid");
    expect(provider.tokenRequests[0]!.params.client_secret).toBeUndefined();
  });

  // ─── The defect that shipped ───────────────────────────────────────────

  // The admin registers the app as PUBLIC (the UI's "public client" checkbox)
  // while the manifest still declares `client_secret_post`. Before the fix the
  // exchange posted `client_secret=` and this provider — like Dropbox —
  // answered `invalid_client`, leaving no connection behind.
  it("a public registered client connects even when the manifest declares client_secret_post", async () => {
    startProvider({ clientId: "cid", acceptedAuthMethods: ["none"] });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "" },
    );
    await consentAndCallback(await beginConnect(ctx));

    expect(await storedConnection()).not.toBeNull();
    const request = provider.tokenRequests[0]!;
    expect(request.status).toBe(200);
    expect(request.error).toBeUndefined();
    // The empty secret must be ABSENT, not present-and-empty.
    expect(request.params.client_secret).toBeUndefined();
    expect(request.authorization).toBeUndefined();
  });

  it("a public registered client sends no empty Basic header either", async () => {
    startProvider({ clientId: "cid", acceptedAuthMethods: ["none"] });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_basic" },
      { clientId: "cid", clientSecret: "" },
    );
    await consentAndCallback(await beginConnect(ctx));

    expect(await storedConnection()).not.toBeNull();
    expect(provider.tokenRequests[0]!.authorization).toBeUndefined();
    expect(provider.tokenRequests[0]!.status).toBe(200);
  });

  // ─── Offline access: the second half of the same incident ──────────────

  // A provider that gates refresh tokens on an authorize-time flag (Google
  // `access_type=offline`, Dropbox `token_access_type=offline`, Reddit
  // `duration=permanent`) returns a short-lived token and NO refresh token
  // when the manifest omits it. The platform must refuse rather than persist a
  // connection that dies at expiry.
  it("refuses a connection when the manifest omits the provider's offline flag", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      offlineParam: { name: "token_access_type", value: "offline" },
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    const html = await consentAndCallback(await beginConnect(ctx));

    // The exchange itself succeeded — the provider simply issued no refresh
    // token — so this is the platform's own guard, not a provider error.
    expect(provider.tokenRequests[0]!.status).toBe(200);
    expect(provider.issuedRefreshTokens).toHaveLength(0);
    expect(await storedConnection()).toBeNull();
    expect(html).toContain("window.close");
  });

  it("connects when the manifest declares the provider's offline flag", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      offlineParam: { name: "token_access_type", value: "offline" },
    });
    await setup(
      ctx,
      provider,
      {
        tokenEndpointAuthMethod: "client_secret_post",
        authorizationParams: { token_access_type: "offline" },
      },
      { clientId: "cid", clientSecret: "shh" },
    );
    // The flag must actually reach the authorize URL.
    const authUrl = await beginConnect(ctx);
    expect(new URL(authUrl).searchParams.get("token_access_type")).toBe("offline");

    await consentAndCallback(authUrl);
    const connection = await storedConnection();
    expect(connection).not.toBeNull();
    expect(decryptCredentialsToStringMap(connection!.credentialsEncrypted).refresh_token).toBe(
      provider.issuedRefreshTokens[0],
    );
  });

  // A provider that issues access-only tokens BY DESIGN (many remote MCP
  // servers) is not a misconfiguration. Before this, the manifest could say so
  // and be ignored: the conformance gate accepted the declaration while this
  // path still refused the connection, so a manifest passed CI and failed at a
  // user's consent screen.
  it("persists an access-only connection when the manifest declares refresh_token_issuance=not_supported", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      // Gated on a flag the manifest deliberately does not send → no refresh token.
      offlineParam: { name: "token_access_type", value: "offline" },
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", refreshTokenIssuance: "not_supported" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));

    expect(provider.issuedRefreshTokens).toHaveLength(0);
    const connection = await storedConnection();
    // Persisted, not refused — it re-authorises at expiry, by design.
    expect(connection).not.toBeNull();
    expect(decryptCredentialsToStringMap(connection!.credentialsEncrypted).refresh_token).toBe(
      undefined,
    );
  });

  // The declaration is authoritative only for "not_supported". A manifest that
  // says nothing still gets the strict refusal, which is what caught
  // the Dropbox integration.
  it("still refuses when the manifest declares nothing", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
      offlineParam: { name: "token_access_type", value: "offline" },
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));
    expect(await storedConnection()).toBeNull();
  });

  // ─── Protocol discipline the provider enforces for us ──────────────────

  it("sends a PKCE challenge the provider can verify", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    await consentAndCallback(await beginConnect(ctx));

    expect(provider.authorizeRequests[0]!.params.code_challenge_method).toBe("S256");
    expect(provider.tokenRequests[0]!.params.code_verifier).toBeTruthy();
    // A verifier that did not match would have been refused by the provider.
    expect(provider.tokenRequests[0]!.status).toBe(200);
    expect(await storedConnection()).not.toBeNull();
  });

  it("never redeems the same authorization code twice", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    const authUrl = await beginConnect(ctx);
    const consent = await fetch(authUrl, { redirect: "manual" });
    const location = new URL(consent.headers.get("Location")!);
    const code = location.searchParams.get("code")!;
    const state = location.searchParams.get("state")!;
    const callback = `/api/integrations/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;

    expect((await app.request(callback)).status).toBe(200);
    expect(await storedConnection()).not.toBeNull();

    // Replay: the state is consume-once, so the platform must not even reach
    // the provider a second time.
    const before = provider.tokenRequests.length;
    const replay = await app.request(callback, { headers: { "Accept-Language": "en" } });
    expect(replay.status).toBe(200);
    expect(await replay.text()).toMatch(/Could not complete the connection|try again/i);
    expect(provider.tokenRequests.length).toBe(before);
  });

  it("names the missing OAuth client when it is deleted between start and callback", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "shh" },
    );
    const authUrl = await beginConnect(ctx);
    await db.delete(integrationOauthClients);
    const html = await consentAndCallback(authUrl);

    expect(html).toContain("is no longer available");
    expect(html).not.toContain("expired");
    expect(provider.tokenRequests).toHaveLength(0);
    expect(await storedConnection()).toBeNull();
  });

  it("says that the account lacks an identity claim the integration requires", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "shh",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post", requiredIdentityClaims: ["employee_id"] },
      { clientId: "cid", clientSecret: "shh" },
    );
    const html = await consentAndCallback(await beginConnect(ctx));

    expect(html).toContain("does not provide all the identity information");
    expect(await storedConnection()).toBeNull();
  });

  it("surfaces the provider's error code when client credentials are wrong", async () => {
    startProvider({
      clientId: "cid",
      clientSecret: "the-real-secret",
      acceptedAuthMethods: ["client_secret_post"],
    });
    await setup(
      ctx,
      provider,
      { tokenEndpointAuthMethod: "client_secret_post" },
      { clientId: "cid", clientSecret: "the-wrong-secret" },
    );
    const html = await consentAndCallback(await beginConnect(ctx));

    expect(provider.tokenRequests[0]!.error).toBe("invalid_client");
    expect(await storedConnection()).toBeNull();
    // The callback page names the machine-readable code so an operator can act
    // on it — a generic sentence alone is what sent the last one to support.
    expect(html).toContain("invalid_client");
  });

  // ─── A registered client belongs to one authorization server ───────────

  describe("credentials entered for one authorization server", () => {
    const CREDENTIALS = { clientId: "cid", clientSecret: "shh" };
    let other: StrictAuthorizationServer;
    let issuerServer: ReturnType<typeof Bun.serve> | undefined;

    beforeEach(async () => {
      const options: StrictAuthorizationServerOptions = {
        ...CREDENTIALS,
        acceptedAuthMethods: ["client_secret_post"],
        expiresIn: 60,
      };
      startProvider(options);
      other = createStrictAuthorizationServer({ subject: "account-1", ...options });
      await setup(ctx, provider, { tokenEndpointAuthMethod: "client_secret_post" }, CREDENTIALS);
    });

    afterEach(() => {
      other.stop();
      issuerServer?.stop(true);
      issuerServer = undefined;
    });

    /** Edit the auth the connects read; `undefined` removes a member. */
    async function editAuth(
      members: Record<string, string | string[] | undefined>,
      manifest: Record<string, unknown> = {},
    ): Promise<void> {
      const [pkg] = await db.select().from(packages).where(eq(packages.id, INTEGRATION));
      const draft = structuredClone(pkg!.draftManifest) as {
        auths: Record<string, Record<string, unknown>>;
      };
      Object.assign(draft.auths[AUTH_KEY]!, members);
      Object.assign(draft, manifest);
      await db
        .update(packages)
        .set({ draftManifest: JSON.parse(JSON.stringify(draft)) })
        .where(eq(packages.id, INTEGRATION));
    }

    const useServer = (server: StrictAuthorizationServer) =>
      editAuth({
        authorization_endpoint: server.authorizationEndpoint,
        token_endpoint: server.tokenEndpoint,
      });

    /** An issuer on its own origin whose metadata sends to `server`; `down` answers 503. */
    function startIssuer(
      server: StrictAuthorizationServer,
      metadata: Record<string, unknown> = {},
    ) {
      const state = { down: false, requests: 0 };
      issuerServer = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          state.requests += 1;
          return state.down
            ? new Response("unavailable", { status: 503 })
            : Response.json({
                issuer: new URL(req.url).origin,
                authorization_endpoint: server.authorizationEndpoint,
                token_endpoint: server.tokenEndpoint,
                code_challenge_methods_supported: ["S256"],
                ...metadata,
              });
        },
      });
      return { url: `http://127.0.0.1:${issuerServer.port}`, state };
    }

    const startConnect = () =>
      app.request(`/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: "{}",
      });

    async function clientRow() {
      const [row] = await db
        .select()
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.integrationId, INTEGRATION));
      return row!;
    }

    async function editClient(body: Record<string, unknown>, status = 200) {
      const res = await app.request(
        `/api/integrations/${INTEGRATION}/oauth-clients/${(await clientRow()).id}`,
        {
          method: "PATCH",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(res.status).toBe(status);
      return (await res.json()) as { code?: string };
    }

    const originOf = (server: StrictAuthorizationServer) => new URL(server.tokenEndpoint).origin;

    it("sends nobody to another server until the credentials are saved again", async () => {
      await useServer(other);
      const refused = await startConnect();
      expect(refused.status).toBe(409);
      const problem = (await refused.json()) as { code: string; detail: string };
      expect(problem.code).toBe("oauth_client_server_changed");
      expect(problem.detail).toContain(originOf(provider));
      expect(problem.detail).toContain(originOf(other));
      expect(problem.detail).toContain("saves the client's credentials again");
      expect(problem.detail).toContain("registers a new client and makes it the default");

      // An edit of anything else says nothing of the server.
      await editClient({ redirect_uri: null });
      await editClient({ token_endpoint_auth_method: "client_secret_post" });
      expect((await startConnect()).status).toBe(409);

      await editClient({ client_secret: "shh" });
      await consentAndCallback(await beginConnect(ctx));
      expect(await storedConnection()).not.toBeNull();
      expect(provider.tokenRequests).toHaveLength(0);
      expect(other.tokenRequests.map((r) => r.status)).toEqual([200]);
    });

    describe("what the client lists say", () => {
      /** `server_changed` of the client on the space's list, then on the organization's. */
      async function serverChanged(): Promise<boolean[]> {
        return Promise.all(
          ["integrations", "org-integrations"].map(async (level) => {
            const res = await app.request(
              `/api/${level}/${INTEGRATION}/auths/${AUTH_KEY}/clients`,
              { headers: authHeaders(ctx) },
            );
            expect(res.status).toBe(200);
            const { data } = (await res.json()) as { data: { server_changed: boolean }[] };
            expect(data).toHaveLength(1);
            return data[0]!.server_changed;
          }),
        );
      }

      it("names the change until the credentials are saved again", async () => {
        expect(await serverChanged()).toEqual([false, false]);
        await useServer(other);
        expect(await serverChanged()).toEqual([true, true]);
        await editClient({ redirect_uri: null });
        expect(await serverChanged()).toEqual([true, true]);
        await editClient({ client_secret: "shh" });
        expect(await serverChanged()).toEqual([false, false]);
      });

      it("reads the declaration alone: an issuer's metadata is not fetched", async () => {
        const issuer = startIssuer(provider);
        const declared = { authorization_endpoint: undefined, token_endpoint: undefined };
        await editAuth({ issuer: issuer.url, ...declared });
        await editClient({ client_secret: "shh" });
        const fetched = issuer.state.requests;
        expect(await serverChanged()).toEqual([false, false]);
        await editAuth({ issuer: "https://other-issuer.example.com", ...declared });
        expect(await serverChanged()).toEqual([true, true]);
        expect(issuer.state.requests).toBe(fetched);
      });

      it("does not judge the client on the version a run pinned", async () => {
        await consentAndCallback(await beginConnect(ctx));
        const connection = (await storedConnection())!;
        expect(
          await refreshOutcome(ctx, connection.id, { token_endpoint: other.tokenEndpoint }),
        ).toMatchObject({ status: "retry", cause: "oauth_client_rejected" });
        expect(other.tokenRequests).toHaveLength(0);
        expect((await clientRow()).lastRefreshError).toBeNull();
        expect(await serverChanged()).toEqual([false, false]);
      });

      it("claims nothing for a client whose server was not recorded", async () => {
        await db
          .update(integrationOauthClients)
          .set({ registeredIssuer: null, registeredTokenOrigin: null });
        await useServer(other);
        expect(await serverChanged()).toEqual([false, false]);
      });
    });

    it("counts a public client's declaration as saving its credentials", async () => {
      await useServer(other);
      await editClient({ token_endpoint_auth_method: "none", client_secret: "" });
      expect(await clientRow()).toMatchObject({ registeredTokenOrigin: originOf(other) });
      expect((await startConnect()).status).toBe(200);
    });

    it("judges a declared token endpoint without asking the issuer", async () => {
      const issuer = startIssuer(provider);
      await editAuth({ issuer: issuer.url });
      await useServer(other);
      expect((await startConnect()).status).toBe(409);
      expect(issuer.state.requests).toBe(0);
    });

    it("stays usable when only the path of the token endpoint changes", async () => {
      await editAuth({ token_endpoint: `${originOf(provider)}/v2/token` });
      expect((await startConnect()).status).toBe(200);
    });

    it("refuses nothing for a client whose server was not recorded", async () => {
      await db
        .update(integrationOauthClients)
        .set({ registeredIssuer: null, registeredTokenOrigin: null });
      await useServer(other);
      expect((await startConnect()).status).toBe(200);
    });

    it("exchanges no code once the credentials belong to another server", async () => {
      const authUrl = await beginConnect(ctx);
      await useServer(other);
      await editClient({ client_secret: "shh" });
      const html = await consentAndCallback(authUrl);
      expect(html).toContain("registered for another authorization server");
      expect(provider.tokenRequests).toHaveLength(0);
      expect(other.tokenRequests).toHaveLength(0);
      expect(await storedConnection()).toBeNull();
    });

    it("refreshes nothing at another server and holds the client responsible, not the connection", async () => {
      await consentAndCallback(await beginConnect(ctx));
      const connection = (await storedConnection())!;
      await useServer(other);

      const outcome = await refreshOutcome(ctx, connection.id);
      expect(outcome).toMatchObject({ status: "retry", cause: "oauth_client_rejected" });
      expect(other.tokenRequests).toHaveLength(0);
      expect(provider.tokenRequests).toHaveLength(1);
      expect(await storedConnection()).toMatchObject({
        needsReconnection: false,
        refreshFailureCount: 0,
        credentialsEncrypted: connection.credentialsEncrypted,
      });
      // The RFC 6749 error of a token endpoint: none answered.
      expect((await clientRow()).lastRefreshError).toBeNull();
    });

    it("records a declared issuer with the token endpoint its metadata names", async () => {
      const issuer = startIssuer(provider);
      await editAuth({
        issuer: issuer.url,
        authorization_endpoint: undefined,
        token_endpoint: undefined,
      });
      // The same token endpoint origin, now read from an issuer: the same server.
      expect((await startConnect()).status).toBe(200);

      await editClient({ client_secret: "shh" });
      expect(await clientRow()).toMatchObject({
        registeredIssuer: issuer.url,
        registeredTokenOrigin: originOf(provider),
      });
      // The issuer stands, its declared token endpoint moves.
      await useServer(other);
      expect((await startConnect()).status).toBe(409);
    });

    it("sends nobody to the token endpoint only another server's metadata names", async () => {
      const issuer = startIssuer(other);
      await editAuth({
        issuer: issuer.url,
        authorization_endpoint: undefined,
        token_endpoint: undefined,
      });
      const refused = await startConnect();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "oauth_client_server_changed" });
    });

    describe("while the declared issuer does not answer", () => {
      const issuerOnly = { authorization_endpoint: undefined, token_endpoint: undefined };
      /** The two well-known locations of a root issuer, each asked once. */
      const ONE_DISCOVERY = 2;

      const forgetServer = () =>
        db
          .update(integrationOauthClients)
          .set({ registeredIssuer: null, registeredTokenOrigin: null });

      it.each([
        ["recorded", false],
        ["not recorded", true],
      ] as const)(
        "answers a retryable 503 when it alone names the endpoints (server %s)",
        async (_case, forget) => {
          const issuer = startIssuer(provider);
          issuer.state.down = true;
          await editAuth({ issuer: issuer.url, ...issuerOnly });
          if (forget) await forgetServer();
          const refused = await startConnect();
          expect(refused.status).toBe(503);
          expect(await refused.json()).toMatchObject({ code: "authorization_server_unreachable" });
          expect(issuer.state.requests).toBe(ONE_DISCOVERY);

          issuer.state.down = false;
          await consentAndCallback(await beginConnect(ctx));
          expect(await storedConnection()).not.toBeNull();
        },
      );

      it.each(["authorization_endpoint", "token_endpoint"])(
        "answers a retryable 503 when only the %s is missing",
        async (missing) => {
          const issuer = startIssuer(provider);
          issuer.state.down = true;
          await editAuth({ issuer: issuer.url, [missing]: undefined });
          const refused = await startConnect();
          expect(refused.status).toBe(503);
          expect(await refused.json()).toMatchObject({ code: "authorization_server_unreachable" });
          expect(issuer.state.requests).toBe(ONE_DISCOVERY);
        },
      );

      it("asks it once on a reconnect", async () => {
        await consentAndCallback(await beginConnect(ctx));
        const connection = (await storedConnection())!;
        const issuer = startIssuer(provider);
        issuer.state.down = true;
        await editAuth({ issuer: issuer.url, ...issuerOnly });
        const refused = await app.request(
          `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/oauth2`,
          {
            method: "POST",
            headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
            body: JSON.stringify({ connection_id: connection.id }),
          },
        );
        expect(refused.status).toBe(503);
        expect(issuer.state.requests).toBe(ONE_DISCOVERY);
      });

      it("connects by the endpoints the manifest declares", async () => {
        const issuer = startIssuer(provider);
        issuer.state.down = true;
        await editAuth({ issuer: issuer.url });
        const authUrl = await beginConnect(ctx);
        expect(issuer.state.requests).toBe(ONE_DISCOVERY);
        await consentAndCallback(authUrl);
        expect(await storedConnection()).not.toBeNull();
      });

      it("keeps a hosted link, which works once the server is back", async () => {
        const issuer = startIssuer(provider);
        issuer.state.down = true;
        await editAuth({ issuer: issuer.url, ...issuerOnly });
        const minted = await app.request(
          `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/connect/session`,
          {
            method: "POST",
            headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
            body: "{}",
          },
        );
        expect(minted.status).toBe(200);
        const link = new URL(((await minted.json()) as { connect_url: string }).connect_url);
        const open = () =>
          app.request(`${link.pathname}${link.search}`, {
            redirect: "manual",
            headers: { "Accept-Language": "en" },
          });

        for (let click = 0; click < 2; click++) {
          const refused = await open();
          expect(refused.status).toBe(503);
          const html = await refused.text();
          expect(html).toContain("is not answering right now");
          expect(html).toContain("open this link again");
        }

        issuer.state.down = false;
        const opened = await open();
        expect(opened.status).toBe(302);
        await consentAndCallback(opened.headers.get("Location")!);
        expect(await storedConnection()).not.toBeNull();
      });
    });

    it("takes PKCE and the iss requirement from the declared issuer's metadata", async () => {
      const issuer = startIssuer(provider, {
        code_challenge_methods_supported: ["plain"],
        authorization_response_iss_parameter_supported: true,
      });
      await editAuth({
        issuer: issuer.url,
        authorization_endpoint: undefined,
        token_endpoint: undefined,
        code_challenge_methods_supported: undefined,
      });
      const authUrl = new URL(await beginConnect(ctx));
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("plain");
      const state = await oauthStateStore.get(authUrl.searchParams.get("state")!);
      expect(state!.integration).toMatchObject({
        issuer: issuer.url,
        issParameterSupported: true,
      });
    });

    it("saves nothing when the declared issuer publishes no token endpoint", async () => {
      const issuer = startIssuer(provider, { token_endpoint: undefined });
      await editAuth({
        issuer: issuer.url,
        authorization_endpoint: undefined,
        token_endpoint: undefined,
      });
      const before = await clientRow();
      // Not an outage: the integration's manifest is what to correct.
      const refused = await editClient({ client_secret: "other" }, 400);
      expect(refused).toMatchObject({ detail: expect.stringContaining("token_endpoint") });
      expect(await clientRow()).toEqual(before);
    });

    it("saves nothing while the declared issuer does not answer", async () => {
      const issuer = startIssuer(provider);
      issuer.state.down = true;
      await editAuth({
        issuer: issuer.url,
        authorization_endpoint: undefined,
        token_endpoint: undefined,
      });
      const before = await clientRow();
      const refused = await editClient({ client_secret: "other", redirect_uri: null }, 503);
      expect(refused.code).toBe("authorization_server_unreachable");
      const created = await app.request(
        `/api/integrations/${INTEGRATION}/auths/${AUTH_KEY}/oauth-clients`,
        {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: "cid-2", client_secret: "shh" }),
        },
      );
      expect(created.status).toBe(503);
      expect(await db.select().from(integrationOauthClients)).toEqual([before]);

      issuer.state.down = false;
      await editClient({ client_secret: "shh" });
      expect(await clientRow()).toMatchObject({ registeredTokenOrigin: originOf(provider) });
    });

    it("leaves the record alone when the auth names no fixed server", async () => {
      const before = await clientRow();
      const variables = {
        schema: {
          type: "object",
          properties: { base_url: { type: "string", format: "uri", pattern: "^https://" } },
          required: ["base_url"],
        },
      };
      await editAuth(
        {
          issuer: "{$variable.base_url}",
          authorization_endpoint: undefined,
          token_endpoint: undefined,
          token_endpoint_auth_method: "none",
          authorized_uris: ["{$variable.base_url}/**"],
        },
        { schema_version: "0.3", variables },
      );
      await editClient({ client_secret: "shh" });
      expect(await clientRow()).toMatchObject({
        registeredIssuer: before.registeredIssuer,
        registeredTokenOrigin: before.registeredTokenOrigin,
      });
    });

    // ─── An error response is held to the checks of a code ────────────────

    describe("an authorization error response", () => {
      const callback = async (path: string) => {
        const res = await app.request(`/api/integrations/callback${path}`, {
          headers: { "Accept-Language": "en" },
        });
        expect(res.status).toBe(200);
        return res.text();
      };
      const begin = async () => new URL(await beginConnect(ctx)).searchParams.get("state")!;

      it("tells a user who cancelled what the provider answered, once", async () => {
        const state = await begin();
        expect(await callback(`?error=access_denied&state=${state}`)).toContain(
          "OAuth error: access_denied",
        );
        expect(await callback(`?error=access_denied&state=${state}`)).not.toContain(
          "access_denied",
        );
      });

      it("shows no text that is not an OAuth error code", async () => {
        const text = encodeURIComponent("Your account is suspended, call 555-0100");
        const html = await callback(`?error=${text}&state=${await begin()}`);
        expect(html).not.toContain("555-0100");
        expect(html).toContain("refused the authorization request");
      });

      it("is not shown as the provider's when another server sent it", async () => {
        const issuer = startIssuer(provider, {
          authorization_response_iss_parameter_supported: true,
        });
        await editAuth({ issuer: issuer.url });
        await editClient({ client_secret: "shh" });
        const own = encodeURIComponent(issuer.url);
        const foreign = encodeURIComponent("https://other-issuer.example.com");

        for (const path of [
          `?error=access_denied&iss=${foreign}&state=${await begin()}`,
          `?error=access_denied&state=${await begin()}`,
          `/${"A".repeat(22)}?error=access_denied&iss=${own}&state=${await begin()}`,
        ]) {
          const html = await callback(path);
          expect(html).toContain("did not come from the authorization server");
          expect(html).not.toContain("access_denied");
        }
        expect(await callback(`?error=access_denied&iss=${own}&state=${await begin()}`)).toContain(
          "OAuth error: access_denied",
        );
      });
    });
  });
});
