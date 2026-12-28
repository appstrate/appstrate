// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import {
  initiateIntegrationOAuth,
  handleIntegrationOAuthCallback,
  handleIntegrationOAuthError,
  OAuthCallbackError,
  type OAuthClientResolver,
  type OAuthStateRecord,
  type OAuthStateStore,
  type ResolvedOAuthClient,
} from "../src/index.ts";

/** A resolver answering one client for any ref, recording what it was asked. */
function resolverFor(
  client: Partial<ResolvedOAuthClient> | null = {},
): OAuthClientResolver & { calls: Parameters<OAuthClientResolver>[0][] } {
  const calls: Parameters<OAuthClientResolver>[0][] = [];
  const resolve = async (ref: Parameters<OAuthClientResolver>[0]) => {
    calls.push(ref);
    return client && { clientId: "client-id", clientSecret: "client-secret", ...client };
  };
  return Object.assign(resolve, { calls });
}

function memoryStore(): OAuthStateStore & { _data: Map<string, OAuthStateRecord> } {
  const data = new Map<string, OAuthStateRecord>();
  return {
    _data: data,
    async set(key, record) {
      data.set(key, record);
    },
    async get(key) {
      return data.get(key) ?? null;
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

// Patches global fetch for the duration of a single test. Tests that
// don't fetch leave it alone.
function withFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

describe("initiateIntegrationOAuth", () => {
  let store: ReturnType<typeof memoryStore>;

  beforeEach(() => {
    store = memoryStore();
  });

  it("returns an authorize URL with PKCE S256 and the requested scopes", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@official/gmail",
      authKey: "primary",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      clientId: "abc.apps.googleusercontent.com",
      clientRef: "client-ref",
      scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      redirectUri: "http://localhost:3000/api/integrations/callback",
      orgId: "org_1",
      spaceId: "spc_1",
      actor: { type: "user", id: "u_1" },
    });
    const url = new URL(result.authUrl);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("abc.apps.googleusercontent.com");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("scope")).toBe(
      "openid email https://www.googleapis.com/auth/gmail.readonly",
    );
    expect(url.searchParams.get("state")).toBe(result.state);
  });

  it("preserves the integration discriminator in the persisted state record", async () => {
    const { state } = await initiateIntegrationOAuth(store, {
      packageId: "@org/widget",
      authKey: "github",
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      clientId: "Iv1.x",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    const stored = await store.get(state);
    expect(stored).not.toBeNull();
    expect(stored?.integration?.packageId).toBe("@org/widget");
    expect(stored?.integration?.authKey).toBe("github");
    expect(stored?.subjectId).toBe("__integration__:@org/widget:github");
  });

  it("emits the RFC 8707 `resource` parameter when the auth declares an audience", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@official/mcp",
      authKey: "primary",
      authorizationEndpoint: "https://idp.example.com/authorize",
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "client",
      clientRef: "client-ref",
      resource: "https://api.example.com",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    expect(new URL(result.authUrl).searchParams.get("resource")).toBe("https://api.example.com");
  });

  it("appends with `&` when the authorization URL already has a query string", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@org/x",
      authKey: "a",
      authorizationEndpoint: "https://idp.example.com/authorize?audience=api",
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    expect(result.authUrl).toContain("audience=api&client_id=");
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("audience")).toBe("api");
    expect(url.searchParams.get("client_id")).toBe("c");
  });

  it("merges authorizationParams into the authorize URL (e.g. Google access_type=offline)", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@official/google-drive",
      authKey: "primary",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      clientId: "abc.apps.googleusercontent.com",
      clientRef: "client-ref",
      authorizationParams: { access_type: "offline", prompt: "consent" },
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("access_type")).toBe("offline");
  });

  describe("new-connection params", () => {
    const PICKER = { prompt: "select_account" };
    const urlWith = async (input: {
      authorizationParams?: Record<string, unknown>;
      newConnectionParams?: Record<string, string>;
      connectionId?: string;
    }) => {
      const result = await initiateIntegrationOAuth(store, {
        packageId: "@official/google-drive",
        authKey: "primary",
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        clientId: "c",
        clientRef: "client-ref",
        ...input,
        redirectUri: "http://localhost:3000/cb",
        orgId: "o",
        spaceId: "a",
        actor: { type: "user", id: "u" },
      });
      return new URL(result.authUrl).searchParams;
    };
    const promptWith = async (input: Parameters<typeof urlWith>[0]) =>
      (await urlWith(input)).getAll("prompt");

    it("sends no prompt of its own: a provider that declares nothing receives none", async () => {
      // Not every authorization server ignores an unknown `prompt`; some refuse the request.
      expect(await promptWith({})).toEqual([]);
      expect(await promptWith({ authorizationParams: { access_type: "offline" } })).toEqual([]);
    });

    it("sends the declared params on a new connection", async () => {
      expect(await promptWith({ newConnectionParams: PICKER })).toEqual(["select_account"]);
      const url = await urlWith({ newConnectionParams: { login_hint_mode: "ask" } });
      expect(url.get("login_hint_mode")).toBe("ask");
    });

    it("sends none of them on a reconnect: the connection already names its account", async () => {
      const url = await urlWith({
        authorizationParams: { access_type: "offline", prompt: "consent" },
        newConnectionParams: { ...PICKER, login_hint_mode: "ask" },
        connectionId: "11111111-1111-4111-8111-111111111111",
      });
      expect(url.getAll("prompt")).toEqual(["consent"]);
      expect(url.has("login_hint_mode")).toBe(false);
    });

    it("unions its prompt with authorization_params', the always-sent values first", async () => {
      // Google gates refresh-token re-issuance on `consent`: it must survive the merge.
      expect(
        await promptWith({
          authorizationParams: { access_type: "offline", prompt: "consent" },
          newConnectionParams: PICKER,
        }),
      ).toEqual(["consent select_account"]);
      expect(
        await promptWith({
          authorizationParams: { prompt: "login consent" },
          newConnectionParams: PICKER,
        }),
      ).toEqual(["login consent select_account"]);
    });

    it("does not repeat a prompt value both declare", async () => {
      expect(
        await promptWith({
          authorizationParams: { prompt: "select_account consent" },
          newConnectionParams: PICKER,
        }),
      ).toEqual(["select_account consent"]);
    });

    it("sends authorization_params' prompt=none as written (OIDC forbids combining it)", async () => {
      expect(
        await promptWith({ authorizationParams: { prompt: "none" }, newConnectionParams: PICKER }),
      ).toEqual(["none"]);
    });

    it("never replaces a parameter the platform sets", async () => {
      const url = await urlWith({
        newConnectionParams: { client_id: "other", redirect_uri: "https://evil.example/cb" },
      });
      expect(url.get("client_id")).toBe("c");
      expect(url.get("redirect_uri")).toBe("http://localhost:3000/cb");
    });
  });

  describe("authorizationParams encoding", () => {
    const authorizeUrlWith = async (authorizationParams: Record<string, unknown>) => {
      const result = await initiateIntegrationOAuth(store, {
        packageId: "@x/y",
        authKey: "a",
        authorizationEndpoint: "https://idp/authorize",
        tokenEndpoint: "https://idp/token",
        clientId: "c",
        clientRef: "client-ref",
        authorizationParams,
        redirectUri: "http://localhost:3000/cb",
        orgId: "o",
        spaceId: "a",
        actor: { type: "user", id: "u" },
      });
      return new URL(result.authUrl);
    };

    it("passes string values through unchanged", async () => {
      const url = await authorizeUrlWith({ login_hint: "a b@x.io" });
      expect(url.searchParams.get("login_hint")).toBe("a b@x.io");
    });

    it("encodes numbers and booleans as JSON scalars", async () => {
      const url = await authorizeUrlWith({ max_age: 0, silent: true });
      expect(url.searchParams.get("max_age")).toBe("0");
      expect(url.searchParams.get("silent")).toBe("true");
    });

    it("serializes an object value (OIDC claims) as JSON", async () => {
      const claims = { id_token: { email: { essential: true } } };
      const url = await authorizeUrlWith({ claims });
      expect(JSON.parse(url.searchParams.get("claims")!)).toEqual(claims);
    });

    it("serializes an array value as JSON", async () => {
      const url = await authorizeUrlWith({ acr_values: ["a", "b"] });
      expect(JSON.parse(url.searchParams.get("acr_values")!)).toEqual(["a", "b"]);
    });

    it("skips null and undefined values", async () => {
      const url = await authorizeUrlWith({ a: null, b: undefined, c: "ok" });
      expect(url.searchParams.has("a")).toBe(false);
      expect(url.searchParams.has("b")).toBe(false);
      expect(url.searchParams.get("c")).toBe("ok");
    });
  });

  it("captures end_user actor", async () => {
    const { state } = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      authorizationEndpoint: "https://idp/authorize",
      tokenEndpoint: "https://idp/token",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "end_user", id: "eu_1" },
    });
    const stored = await store.get(state);
    expect(stored?.userId).toBeNull();
    expect(stored?.endUserId).toBe("eu_1");
  });

  it("performs PKCE-S256 when code_challenge_methods_supported includes S256", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      authorizationEndpoint: "https://idp/authorize",
      tokenEndpoint: "https://idp/token",
      clientId: "c",
      clientRef: "client-ref",
      codeChallengeMethodsSupported: ["S256"],
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await store.get(result.state);
    expect(stored?.codeVerifier).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("skips PKCE when code_challenge_methods_supported is empty (IdP advertises no method)", async () => {
    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      authorizationEndpoint: "https://idp/authorize",
      tokenEndpoint: "https://idp/token",
      clientId: "c",
      clientRef: "client-ref",
      codeChallengeMethodsSupported: [],
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("code_challenge")).toBeNull();
    expect(url.searchParams.get("code_challenge_method")).toBeNull();
    const stored = await store.get(result.state);
    expect(stored?.codeVerifier).toBe("");
  });

  it("infers PKCE-S256 from discovery when the manifest only declares an issuer (AFPS §7.3, RFC 8414 §2)", async () => {
    // Manifest: only `issuer`, no `code_challenge_methods_supported`.
    // IdP discovery: advertises S256. Expected: request uses S256.
    const discover = (async () => ({
      authorizationEndpoint: "https://idp.example.com/authorize",
      tokenEndpoint: "https://idp.example.com/token",
      codeChallengeMethodsSupported: ["S256"],
    })) as unknown as typeof import("../src/oauth-discovery.ts").resolveOAuthEndpoints;

    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      issuer: "https://idp.example.com",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
      discover,
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("falls back to the S256 default when the manifest only declares an issuer and discovery is silent on PKCE", async () => {
    // Manifest: only `issuer`. Discovery: returns endpoints but NO
    // `code_challenge_methods_supported`. Expected: AFPS-conformant default
    // → S256.
    const discover = (async () => ({
      authorizationEndpoint: "https://idp.example.com/authorize",
      tokenEndpoint: "https://idp.example.com/token",
      // codeChallengeMethodsSupported intentionally absent
    })) as unknown as typeof import("../src/oauth-discovery.ts").resolveOAuthEndpoints;

    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      issuer: "https://idp.example.com",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
      discover,
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("honours an explicit manifest code_challenge_methods_supported over any discovery hint", async () => {
    // Manifest: `code_challenge_methods_supported: ["plain"]`. Discovery
    // (defensive — even if it returned S256, manifest wins).
    // Expected: request uses plain.
    const discover = (async () => ({
      authorizationEndpoint: "https://idp.example.com/authorize",
      tokenEndpoint: "https://idp.example.com/token",
      codeChallengeMethodsSupported: ["S256"],
    })) as unknown as typeof import("../src/oauth-discovery.ts").resolveOAuthEndpoints;

    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      issuer: "https://idp.example.com",
      clientId: "c",
      clientRef: "client-ref",
      codeChallengeMethodsSupported: ["plain"],
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
      discover,
    });
    const url = new URL(result.authUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("plain");
    // RFC 7636 §4.2 — plain challenge equals the verifier verbatim.
    const challenge = url.searchParams.get("code_challenge");
    const stored = await store.get(result.state);
    expect(challenge).toBe(stored?.codeVerifier ?? "");
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("resolves missing endpoints from issuer discovery (RFC 8414 / OIDC)", async () => {
    const discover = (async () => ({
      authorizationEndpoint: "https://disco.example.com/authorize",
      tokenEndpoint: "https://disco.example.com/token",
    })) as unknown as typeof import("../src/oauth-discovery.ts").resolveOAuthEndpoints;

    const result = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      issuer: "https://disco.example.com",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
      discover,
    });
    const url = new URL(result.authUrl);
    expect(url.origin).toBe("https://disco.example.com");
    expect(url.pathname).toBe("/authorize");
    const stored = await store.get(result.state);
    expect(stored?.integration?.tokenEndpoint).toBe("https://disco.example.com/token");
  });

  it("manual endpoints override discovery (AFPS §7.3 — manual wins, discovery enriches)", async () => {
    // Per AFPS §7.3: when `issuer` is declared, discovery DOES run (to
    // project userinfo / PKCE caps), but manual endpoints are authoritative
    // and the discovered values must never override them. The resolver may
    // touch `fetch`; what matters is that the resulting endpoints are the
    // manual ones.
    const result = await withFetch(
      (async () =>
        new Response(
          JSON.stringify({
            issuer: "https://disco.example.com",
            authorization_endpoint: "https://disco.example.com/authorize",
            token_endpoint: "https://disco.example.com/token",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch,
      () =>
        initiateIntegrationOAuth(store, {
          packageId: "@x/y",
          authKey: "a",
          issuer: "https://disco.example.com",
          authorizationEndpoint: "https://manual.example.com/authorize",
          tokenEndpoint: "https://manual.example.com/token",
          clientId: "c",
          clientRef: "client-ref",
          redirectUri: "http://localhost:3000/cb",
          orgId: "o",
          spaceId: "a",
          actor: { type: "user", id: "u" },
        }),
    );
    expect(new URL(result.authUrl).origin).toBe("https://manual.example.com");
    const stored = await store.get(result.state);
    expect(stored?.integration?.tokenEndpoint).toBe("https://manual.example.com/token");
  });

  const AUTHORIZE = { authorizationEndpoint: "https://idp.example.com/authorize" };
  const UNREACHABLE = { metadataUnreachable: true } as const;
  it.each([
    ["nothing names an endpoint", {}, "misconfigured", "authorization_endpoint"],
    ["nothing names the token endpoint", AUTHORIZE, "misconfigured", "token_endpoint"],
    ["no metadata answered", UNREACHABLE, "transient", "authorization_endpoint"],
    [
      "no metadata answered the token endpoint",
      { ...AUTHORIZE, ...UNREACHABLE },
      "transient",
      "token_endpoint",
    ],
  ] as const)("throws when %s", async (_case, endpoints, kind, missing) => {
    const err = await initiateIntegrationOAuth(store, {
      packageId: "@x/y",
      authKey: "a",
      clientId: "c",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/cb",
      orgId: "o",
      spaceId: "a",
      actor: { type: "user", id: "u" },
      discover: async () => endpoints,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe(kind);
    expect((err as OAuthCallbackError).message).toContain(`No ${missing} resolved`);
  });

  describe("the authorization endpoint, declared or discovered", () => {
    const start = (address: string, discovered: boolean) => {
      const endpoints = {
        authorizationEndpoint: address,
        tokenEndpoint: "https://idp.example.com/token",
      };
      return initiateIntegrationOAuth(store, {
        packageId: "@x/y",
        authKey: "a",
        clientId: "c",
        clientRef: "client-ref",
        redirectUri: "http://localhost:3000/cb",
        orgId: "o",
        spaceId: "a",
        actor: { type: "user", id: "u" },
        ...(discovered ? { discover: async () => endpoints } : endpoints),
      });
    };

    it.each(["app:authorize", "ftp://idp.example.com/authorize", "/authorize"])(
      "has to be an http(s) URL: %j",
      async (address) => {
        for (const discovered of [false, true]) {
          const err = await start(address, discovered).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(OAuthCallbackError);
          expect((err as OAuthCallbackError).kind).toBe("misconfigured");
          expect(store._data.size).toBe(0);
        }
      },
    );

    it.each([
      ["https:idp.example.com/authorize", "https://idp.example.com/authorize?"],
      ["https://idp.example.com/auth\norize", "https://idp.example.com/authorize?"],
      ["http://localhost:8080/authorize?tenant=t", "http://localhost:8080/authorize?tenant=t&"],
    ])("is used as parsed: %j", async (address, used) => {
      for (const discovered of [false, true]) {
        expect((await start(address, discovered)).authUrl).toStartWith(used);
      }
    });
  });
});

describe("handleIntegrationOAuthCallback", () => {
  let store: ReturnType<typeof memoryStore>;

  beforeEach(() => {
    store = memoryStore();
  });

  async function seedState(overrides?: Partial<Parameters<typeof initiateIntegrationOAuth>[1]>) {
    return initiateIntegrationOAuth(store, {
      packageId: "@official/gmail",
      authKey: "primary",
      authorizationEndpoint: "https://idp/authorize",
      tokenEndpoint: "https://idp/token",
      clientId: "client-id",
      clientRef: "client-ref",
      scopes: ["openid", "email"],
      redirectUri: "http://localhost:3000/cb",
      orgId: "org_1",
      spaceId: "spc_1",
      actor: { type: "user", id: "u_1" },
      ...overrides,
    });
  }

  it("exchanges the code, deletes state, and returns the parsed token shape", async () => {
    // Pin `client_secret_post` so the test exercises the body-credential
    // path independent of the default-auth-method flip (AFPS
    // changed the default-when-missing from POST to BASIC).
    const { state } = await seedState();
    let captured: { url: string; body: string; headers: Record<string, string> } | null = null;
    const stubFetch = (async (input: Request | URL | string, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? String(init.body) : "";
      const headers: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => (headers[k] = v));
      } else if (init?.headers) {
        Object.assign(headers, init.headers as Record<string, string>);
      }
      captured = { url, body, headers };
      return new Response(
        JSON.stringify({
          access_token: "AT",
          refresh_token: "RT",
          expires_in: 3600,
          scope: "openid email",
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const resolve = resolverFor({ tokenEndpointAuthMethod: "client_secret_post" });
    const result = await handleIntegrationOAuthCallback(
      store,
      resolve,
      "AUTH_CODE",
      state,
      stubFetch,
    );
    // The secret comes from the resolver, asked by the state's client ref and space.
    expect(resolve.calls).toEqual([
      {
        clientRef: "client-ref",
        packageId: "@official/gmail",
        authKey: "primary",
        orgId: "org_1",
        spaceId: "spc_1",
      },
    ]);

    expect(captured).not.toBeNull();
    expect(captured!.url).toBe("https://idp/token");
    const params = new URLSearchParams(captured!.body);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("AUTH_CODE");
    expect(params.get("redirect_uri")).toBe("http://localhost:3000/cb");
    expect(params.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(params.get("client_id")).toBe("client-id");
    expect(params.get("client_secret")).toBe("client-secret");

    expect(result.packageId).toBe("@official/gmail");
    expect(result.authKey).toBe("primary");
    expect(result.accessToken).toBe("AT");
    expect(result.refreshToken).toBe("RT");
    expect(result.scopesGranted).toEqual(["openid", "email"]);
    expect(result.actor).toEqual({ type: "user", id: "u_1" });

    // State row is consumed
    expect(await store.get(state)).toBeNull();
  });

  // AFPS (CC-10, §7.3): when the manifest omits
  // `token_endpoint_auth_method`, the runtime now defaults to
  // `client_secret_basic` — the RFC 8414 §2 / RFC 7591 §2 default.
  // Manifest-explicit values still win.
  it("defaults to client_secret_basic when the client resolves no token_endpoint_auth_method", async () => {
    const { state } = await seedState();
    let captured: { body: string; headers: Record<string, string> } | null = null;
    const stub = (async (_input: unknown, init?: RequestInit) => {
      const body = init?.body ? String(init.body) : "";
      const headers: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => (headers[k] = v));
      } else if (init?.headers) {
        Object.assign(headers, init.headers as Record<string, string>);
      }
      captured = { body, headers };
      return new Response(
        JSON.stringify({ access_token: "AT", expires_in: 60, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    const authHeader = captured!.headers["Authorization"] ?? captured!.headers["authorization"];
    expect(authHeader?.startsWith("Basic ")).toBe(true);
    // Basic auth carries credentials in the header, not the body.
    const params = new URLSearchParams(captured!.body);
    expect(params.get("client_secret")).toBeNull();
  });

  it("a client declaring client_secret_post still wins over the default", async () => {
    const { state } = await seedState();
    let captured: { body: string; headers: Record<string, string> } | null = null;
    const stub = (async (_input: unknown, init?: RequestInit) => {
      const body = init?.body ? String(init.body) : "";
      const headers: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => (headers[k] = v));
      } else if (init?.headers) {
        Object.assign(headers, init.headers as Record<string, string>);
      }
      captured = { body, headers };
      return new Response(
        JSON.stringify({ access_token: "AT", expires_in: 60, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await handleIntegrationOAuthCallback(
      store,
      resolverFor({ tokenEndpointAuthMethod: "client_secret_post" }),
      "CODE",
      state,
      stub,
    );
    const authHeader = captured!.headers["Authorization"] ?? captured!.headers["authorization"];
    expect(authHeader).toBeUndefined();
    const params = new URLSearchParams(captured!.body);
    expect(params.get("client_secret")).toBe("client-secret");
  });

  it("threads tokenAuthMethod through to the token exchange", async () => {
    // The exhaustive per-auth-method header/body shaping is covered by
    // token-exchange.test.ts. Here we only assert the callback wrapper
    // forwards `tokenAuthMethod` so the chosen scheme actually reaches the
    // wire (Basic for client_secret_basic).
    const { state } = await seedState();
    let authHeader: string | undefined;
    const stub = (async (_input: unknown, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => (headers[k] = v));
      } else if (init?.headers) {
        Object.assign(headers, init.headers as Record<string, string>);
      }
      authHeader = headers["Authorization"] ?? headers["authorization"];
      return new Response(
        JSON.stringify({ access_token: "AT", expires_in: 60, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await handleIntegrationOAuthCallback(
      store,
      resolverFor({ tokenEndpointAuthMethod: "client_secret_basic" }),
      "CODE",
      state,
      stub,
    );
    expect(authHeader?.startsWith("Basic ")).toBe(true);
  });

  it("emits the RFC 8707 `resource` parameter on the token request when audience set", async () => {
    const { state } = await seedState({ resource: "https://api.example.com" });
    let body = "";
    const stub = (async (_input: unknown, init?: RequestInit) => {
      body = init?.body ? String(init.body) : "";
      return new Response(
        JSON.stringify({ access_token: "AT", expires_in: 60, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    expect(new URLSearchParams(body).get("resource")).toBe("https://api.example.com");
  });

  it("classifies invalid_grant as `revoked` and drops the state row", async () => {
    const { state } = await seedState();
    const stub = (async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    let err: unknown = null;
    try {
      await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("revoked");
    expect(await store.get(state)).toBeNull();
  });

  it("classifies other 4xx as `transient` and preserves the state row for retry", async () => {
    const { state } = await seedState();
    const stub = (async () =>
      new Response(JSON.stringify({ error: "server_error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    let err: unknown = null;
    try {
      await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("transient");
    // State preserved on transient — operator may retry.
    expect(await store.get(state)).not.toBeNull();
  });

  it("rejects missing state with a structured `transient` error", async () => {
    let err: unknown = null;
    try {
      await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", "missing-state-key");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("transient");
  });

  it("rejects when the state record exists but is not an integration state", async () => {
    const record: OAuthStateRecord = {
      state: "S",
      orgId: "o",
      userId: "u",
      spaceId: "a",
      subjectId: "@official/gmail",
      codeVerifier: "v",
      scopesRequested: [],
      redirectUri: "http://localhost/cb",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await store.set("S", record, 60);
    let err: unknown = null;
    try {
      await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", "S");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).subjectId).toBe("@official/gmail");
    // Dispatcher mismatch is a `transient` failure — the routes layer maps it
    // to a retryable error, NOT a "reconnect" prompt.
    expect((err as OAuthCallbackError).kind).toBe("transient");
  });

  it("returns granted and requested scopes when the IdP narrows the request", async () => {
    const { state } = await seedState({ scopes: ["openid", "email", "profile"] });
    const stub = (async () =>
      new Response(
        JSON.stringify({
          access_token: "AT",
          expires_in: 60,
          token_type: "Bearer",
          scope: "openid email",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const result = await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    expect(result.scopesGranted).toEqual(["openid", "email"]);
    expect(result.scopesRequested).toEqual(["openid", "email", "profile"]);
  });

  describe("scopes the response proves without echoing them", () => {
    const granted = async (requested: string[], response: Record<string, unknown>) => {
      const { state } = await seedState({ scopes: requested });
      const stub = (async () =>
        new Response(JSON.stringify({ access_token: "AT", token_type: "Bearer", ...response }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      const result = await handleIntegrationOAuthCallback(
        store,
        resolverFor(),
        "CODE",
        state,
        stub,
      );
      return result.scopesGranted;
    };

    it("counts a requested offline_access as granted when a refresh token came back", async () => {
      expect(
        await granted(["Mail.Read", "offline_access"], { scope: "Mail.Read", refresh_token: "RT" }),
      ).toEqual(["Mail.Read", "offline_access"]);
    });

    it("counts a requested openid as granted when an id_token came back", async () => {
      expect(
        await granted(["openid", "Mail.Read"], { scope: "Mail.Read", id_token: "a.b.c" }),
      ).toEqual(["Mail.Read", "openid"]);
    });

    it("leaves them out when the response carries neither token, or they were not requested", async () => {
      expect(
        await granted(["openid", "Mail.Read", "offline_access"], { scope: "Mail.Read" }),
      ).toEqual(["Mail.Read"]);
      expect(
        await granted(["Mail.Read"], {
          scope: "Mail.Read",
          refresh_token: "RT",
          id_token: "a.b.c",
        }),
      ).toEqual(["Mail.Read"]);
    });
  });

  it("reports the requested scopes as granted when the token response omits `scope` (RFC 6749 §5.1)", async () => {
    const { state } = await seedState({ scopes: ["openid", "email", "profile"] });
    const stub = (async () =>
      new Response(JSON.stringify({ access_token: "AT", token_type: "Bearer" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const result = await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    expect(result.scopesGranted).toEqual(["openid", "email", "profile"]);
  });
});

describe("integration OAuth clientRef round-trip", () => {
  let store: ReturnType<typeof memoryStore>;

  beforeEach(() => {
    store = memoryStore();
  });

  async function initiate(clientRef: string) {
    return initiateIntegrationOAuth(store, {
      packageId: "@official/gmail",
      authKey: "primary",
      authorizationEndpoint: "https://idp/authorize",
      tokenEndpoint: "https://idp/token",
      clientId: "client-id",
      clientRef,
      scopes: ["openid", "email"],
      redirectUri: "http://localhost:3000/cb",
      orgId: "org_1",
      spaceId: "spc_1",
      actor: { type: "user", id: "u_1" },
    });
  }

  it("carries clientRef into the state record", async () => {
    const { state } = await initiate("gmail-system");
    const record = store._data.get(state);
    expect(record?.integration?.clientRef).toBe("gmail-system");
  });

  it("keeps the client's credentials out of the state record", async () => {
    const { state } = await initiate("gmail-system");
    const record = JSON.stringify(store._data.get(state));
    expect(record).not.toContain("client-secret");
    expect(record).not.toContain("clientSecret");
  });

  it("returns clientRef from the callback result so the connection can pin it", async () => {
    const { state } = await initiate("a3f9c1b2-0000-4000-8000-000000000001");
    const stub = (async () =>
      new Response(JSON.stringify({ access_token: "AT", refresh_token: "RT", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const result = await handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, stub);
    expect(result.clientRef).toBe("a3f9c1b2-0000-4000-8000-000000000001");
  });

  it("refuses the callback, and drops the state, when the client no longer resolves", async () => {
    const { state } = await initiate("deleted-client");
    let fetched = false;
    const stub = (async () => {
      fetched = true;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const err = await handleIntegrationOAuthCallback(
      store,
      resolverFor(null),
      "CODE",
      state,
      stub,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("client_unavailable");
    expect(fetched).toBe(false);
    expect(await store.get(state)).toBeNull();
  });
});

describe("integration OAuth mix-up defence (RFC 9207, RFC 9700 §4.4)", () => {
  const ISSUER = "https://forge.example.com";
  let store: ReturnType<typeof memoryStore>;

  beforeEach(() => {
    store = memoryStore();
  });

  /** Discovery stub validating `ISSUER`, optionally advertising RFC 9207 support. */
  function discoverFor(
    issSupported: boolean,
  ): typeof import("../src/index.ts").resolveOAuthEndpoints {
    return async () => ({
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/oauth/authorize`,
      tokenEndpoint: `${ISSUER}/oauth/token`,
      ...(issSupported ? { authorizationResponseIssParameterSupported: true } : {}),
    });
  }

  async function initiate(
    opts: {
      issSupported?: boolean;
      redirectTag?: string;
      authorizationServer?: { issuer: string; issParameterSupported: boolean };
    } = {},
  ) {
    return initiateIntegrationOAuth(store, {
      packageId: "@org/forge",
      authKey: "oauth",
      issuer: ISSUER,
      clientId: "client-id",
      clientRef: "client-ref",
      redirectUri: "http://localhost:3000/api/integrations/callback/tag",
      orgId: "org_1",
      spaceId: "spc_1",
      actor: { type: "user", id: "u_1" },
      discover: discoverFor(opts.issSupported ?? false),
      variables: { base_url: ISSUER },
      ...(opts.redirectTag ? { redirectTag: opts.redirectTag } : {}),
      ...(opts.authorizationServer ? { authorizationServer: opts.authorizationServer } : {}),
    });
  }

  const tokenStub = (() => {
    const calls: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ access_token: "AT", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { impl, calls };
  })();

  async function refusal(promise: Promise<unknown>): Promise<OAuthCallbackError> {
    const err = await promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("issuer_mismatch");
    return err as OAuthCallbackError;
  }

  it("records the validated issuer, the RFC 9207 flag, the tag and the variables in the state", async () => {
    const { state } = await initiate({ issSupported: true, redirectTag: "T".repeat(22) });
    expect(store._data.get(state)?.integration).toMatchObject({
      issuer: ISSUER,
      issParameterSupported: true,
      redirectTag: "T".repeat(22),
      variables: { base_url: ISSUER },
    });
  });

  it("takes the issuer and the iss requirement from the caller's binding, not a second discovery", async () => {
    // The client was chosen on metadata requiring `iss`; this call's discovery (a cache expiry,
    // a server answering differently) says otherwise and names nothing new: the binding wins.
    const { state } = await initiate({
      issSupported: false,
      authorizationServer: { issuer: ISSUER, issParameterSupported: true },
    });
    expect(store._data.get(state)?.integration).toMatchObject({
      issuer: ISSUER,
      issParameterSupported: true,
    });
    const before = tokenStub.calls.length;
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, tokenStub.impl, {
        redirectTag: null,
      }),
    );
    expect(tokenStub.calls.length).toBe(before);
  });

  it("a discovery advertising iss still adds the requirement to a binding without it", async () => {
    const withIt = await initiate({
      issSupported: true,
      authorizationServer: { issuer: ISSUER, issParameterSupported: false },
    });
    expect(store._data.get(withIt.state)?.integration?.issParameterSupported).toBe(true);
    const without = await initiate({
      issSupported: false,
      authorizationServer: { issuer: ISSUER, issParameterSupported: false },
    });
    expect(store._data.get(without.state)?.integration?.issParameterSupported).toBeUndefined();
  });

  it("refuses a response on a document's redirect URI for a state that requires no iss", async () => {
    // A state carrying a `cimd/` tag without the issuer + RFC 9207 requirement (a row's redirect URI
    // on the documents' path): the tag matches, an honest server's iss is present — still refused.
    for (const opts of [
      // Issuer recorded, requirement not: even a matching iss does not complete it.
      { issSupported: false, redirectTag: "cimd/" + "T".repeat(22), iss: ISSUER },
      // No issuer at all: the iss compare would be skipped.
      {
        issSupported: true,
        redirectTag: "cimd/" + "T".repeat(22),
        noIssuer: true,
        iss: "https://honest-b.example.com",
      },
    ]) {
      const { state } = await initiateIntegrationOAuth(store, {
        packageId: "@org/forge",
        authKey: "oauth",
        ...(opts.noIssuer ? {} : { issuer: ISSUER }),
        authorizationEndpoint: `${ISSUER}/oauth/authorize`,
        tokenEndpoint: `${ISSUER}/oauth/token`,
        clientId: "client-id",
        clientRef: "client-ref",
        redirectUri: `http://localhost:3000/api/integrations/callback/${opts.redirectTag}`,
        orgId: "org_1",
        spaceId: "spc_1",
        actor: { type: "user", id: "u_1" },
        discover: opts.noIssuer
          ? async () => ({
              authorizationEndpoint: `${ISSUER}/oauth/authorize`,
              tokenEndpoint: `${ISSUER}/oauth/token`,
            })
          : discoverFor(opts.issSupported),
        redirectTag: opts.redirectTag,
      });
      const before = tokenStub.calls.length;
      await refusal(
        handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, tokenStub.impl, {
          iss: opts.iss,
          redirectTag: opts.redirectTag,
        }),
      );
      expect(tokenStub.calls.length).toBe(before);
    }
  });

  it("accepts a matching iss and returns the issuer and variables", async () => {
    const { state } = await initiate({ issSupported: true });
    const result = await handleIntegrationOAuthCallback(
      store,
      resolverFor({ tokenEndpointAuthMethod: "none", clientSecret: "", issuer: ISSUER }),
      "CODE",
      state,
      tokenStub.impl,
      { iss: ISSUER, redirectTag: null },
    );
    expect(result.issuer).toBe(ISSUER);
    expect(result.variables).toEqual({ base_url: ISSUER });
  });

  it("refuses an iss naming another server, before any exchange, and drops the state", async () => {
    const { state } = await initiate();
    const before = tokenStub.calls.length;
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, tokenStub.impl, {
        iss: "https://gitlab.com",
        redirectTag: null,
      }),
    );
    expect(tokenStub.calls.length).toBe(before);
    expect(await store.get(state)).toBeNull();
  });

  it("refuses a missing iss when the server advertises it", async () => {
    const { state } = await initiate({ issSupported: true });
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", state, tokenStub.impl, {
        redirectTag: null,
      }),
    );
  });

  it("accepts a missing iss when the server does not advertise it", async () => {
    const { state } = await initiate();
    const result = await handleIntegrationOAuthCallback(
      store,
      resolverFor(),
      "CODE",
      state,
      tokenStub.impl,
      { redirectTag: null },
    );
    expect(result.accessToken).toBe("AT");
  });

  it("refuses a response at another server's redirect URI, both ways", async () => {
    const tagged = await initiate({ redirectTag: "A".repeat(22) });
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", tagged.state, tokenStub.impl, {
        redirectTag: null,
      }),
    );
    const tagged2 = await initiate({ redirectTag: "A".repeat(22) });
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", tagged2.state, tokenStub.impl, {
        redirectTag: "B".repeat(22),
      }),
    );
    const plain = await initiate();
    await refusal(
      handleIntegrationOAuthCallback(store, resolverFor(), "CODE", plain.state, tokenStub.impl, {
        redirectTag: "A".repeat(22),
      }),
    );
  });

  it("never presents a client bound to another authorization server", async () => {
    const { state } = await initiate();
    const before = tokenStub.calls.length;
    await refusal(
      handleIntegrationOAuthCallback(
        store,
        resolverFor({ issuer: "https://other.example.com" }),
        "CODE",
        state,
        tokenStub.impl,
        { redirectTag: null },
      ),
    );
    expect(tokenStub.calls.length).toBe(before);
  });

  it("never presents credentials entered for another authorization server", async () => {
    const before = tokenStub.calls.length;
    const exchange = async (tokenOrigin: string) => {
      const { state } = await initiate();
      const outcome = await handleIntegrationOAuthCallback(
        store,
        resolverFor({ registeredAt: { issuer: ISSUER, tokenOrigin } }),
        "CODE",
        state,
        tokenStub.impl,
        { redirectTag: null },
      ).catch((e: unknown) => e);
      expect(await store.get(state)).toBeNull();
      return outcome;
    };
    const err = await exchange("https://other.example.com");
    expect(err).toBeInstanceOf(OAuthCallbackError);
    expect((err as OAuthCallbackError).kind).toBe("client_server_changed");
    expect(tokenStub.calls.length).toBe(before);

    expect(await exchange(ISSUER)).toMatchObject({ accessToken: "AT" });
  });

  describe("an error response", () => {
    it("is accepted from the server the request went to, and spends the state", async () => {
      const { state } = await initiate({ issSupported: true });
      await handleIntegrationOAuthError(store, state, { iss: ISSUER, redirectTag: null });
      expect(await store.get(state)).toBeNull();
    });

    it("is held to the iss and redirect URI rules of a code response", async () => {
      const responses = [
        { iss: "https://gitlab.com", redirectTag: null },
        { redirectTag: null },
        { iss: ISSUER, redirectTag: "A".repeat(22) },
      ];
      for (const response of responses) {
        const { state } = await initiate({ issSupported: true });
        await refusal(handleIntegrationOAuthError(store, state, response));
        expect(await store.get(state)).toBeNull();
      }
    });

    it("answers no flow without its state", async () => {
      const err = await handleIntegrationOAuthError(store, "never-stored", {
        redirectTag: null,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OAuthCallbackError);
      expect((err as OAuthCallbackError).kind).toBe("transient");
    });
  });
});
