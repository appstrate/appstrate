// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  performRefreshTokenExchange,
  performTokenRequest,
  RefreshError,
} from "../src/token-refresh.ts";
import type { RefreshContext } from "../src/token-refresh.ts";

type FetchStub = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

function asFetch(stub: FetchStub): typeof fetch {
  // Bun's `typeof fetch` carries `preconnect`.
  return Object.assign(stub, { preconnect: fetch.preconnect });
}

// The SUT egress is SSRF-guarded (`oauthEgressFetch` does real DNS), so tests
// inject a stub via `ctx.fetchImpl` rather than patching the global `fetch` —
// a non-resolvable test hostname would (correctly) fail-close otherwise.
function withStub<T>(
  impl: FetchStub,
  ctxBase: RefreshContext,
  fn: (ctx: RefreshContext) => Promise<T>,
): Promise<T> {
  return fn({ ...ctxBase, fetchImpl: asFetch(impl) });
}

const ctx: RefreshContext = {
  tokenEndpoint: "https://idp.example.com/token",
  clientId: "client-id",
  clientSecret: "client-secret",
  tokenEndpointAuthMethod: "client_secret_post",
};

function responding(makeResponse: () => Response | Promise<Response>): typeof fetch {
  return asFetch(async () => makeResponse());
}

async function captureError(stub: typeof fetch): Promise<unknown> {
  let err: unknown = null;
  try {
    await performRefreshTokenExchange({ ...ctx, fetchImpl: stub }, "rt_abc", { label: "refresh" });
  } catch (e) {
    err = e;
  }
  return err;
}

describe("performRefreshTokenExchange — token_endpoint_auth_method default (R8b N-3)", () => {
  it("defaults undefined tokenEndpointAuthMethod to client_secret_basic (RFC 8414/7591)", async () => {
    // AFPS default for `token_endpoint_auth_method` is
    // `client_secret_basic`. When the manifest omits the field, the refresh
    // wire MUST send credentials via the Authorization header (Basic auth),
    // NOT via the body — matching Anthropic/Google/GitHub/Slack expectations.
    let capturedHeaders: Headers | undefined;
    let capturedBody: string | undefined;
    const ctxWithoutMethod: RefreshContext = {
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "my-client-id",
      clientSecret: "my-client-secret",
      // tokenEndpointAuthMethod intentionally omitted
    };
    await withStub(
      async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        capturedBody = init?.body as string;
        return new Response(JSON.stringify({ access_token: "new", token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      ctxWithoutMethod,
      (ctx) => performRefreshTokenExchange(ctx, "rt_abc", { label: "refresh" }),
    );
    // Authorization: Basic <base64(client_id:client_secret)>
    expect(capturedHeaders?.get("Authorization")).toMatch(/^Basic /);
    // Body MUST NOT carry client_id / client_secret when using Basic auth.
    expect(capturedBody).not.toContain("client_id=");
    expect(capturedBody).not.toContain("client_secret=");
  });

  it("token_endpoint_auth_method=none sends client_id in body, no secret, no Basic header (RFC 6749 §6 public client)", async () => {
    let capturedHeaders: Headers | undefined;
    let capturedBody: string | undefined;
    const ctxNone: RefreshContext = {
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "public-client-id",
      clientSecret: "", // public clients carry no secret
      tokenEndpointAuthMethod: "none",
    };
    await withStub(
      async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        capturedBody = init?.body as string;
        return new Response(JSON.stringify({ access_token: "new", token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      ctxNone,
      (ctx) => performRefreshTokenExchange(ctx, "rt_abc", { label: "refresh" }),
    );
    // No Authorization header — public clients don't carry credentials in headers.
    expect(capturedHeaders?.get("Authorization")).toBeNull();
    // client_id MUST be in the body (RFC 6749 §3.2.1).
    expect(capturedBody).toContain("client_id=public-client-id");
    // client_secret MUST NOT be in the body — there is no secret to send.
    expect(capturedBody).not.toContain("client_secret=");
    // grant_type + refresh_token are always present.
    expect(capturedBody).toContain("grant_type=refresh_token");
    expect(capturedBody).toContain("refresh_token=rt_abc");
  });

  it("explicit client_secret_post overrides the default", async () => {
    let capturedHeaders: Headers | undefined;
    let capturedBody: string | undefined;
    const ctxPost: RefreshContext = {
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "my-client-id",
      clientSecret: "my-client-secret",
      tokenEndpointAuthMethod: "client_secret_post",
    };
    await withStub(
      async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        capturedBody = init?.body as string;
        return new Response(JSON.stringify({ access_token: "new", token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      ctxPost,
      (ctx) => performRefreshTokenExchange(ctx, "rt_abc", { label: "refresh" }),
    );
    expect(capturedHeaders?.get("Authorization")).toBeNull();
    expect(capturedBody).toContain("client_id=my-client-id");
    expect(capturedBody).toContain("client_secret=my-client-secret");
  });

  // Same invariant as the initial exchange: refresh must not post
  // `client_secret=` either. The pair now arrives already reconciled from
  // `resolveIntegrationClientById`, so an incoherent one is a bug and is
  // refused rather than quietly downgraded.
  it("refuses client_secret_post with a BLANK secret", async () => {
    const ctxBlank: RefreshContext = {
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "my-client-id",
      clientSecret: "",
      tokenEndpointAuthMethod: "client_secret_post",
    };
    let called = false;
    await expect(
      withStub(
        async () => {
          called = true;
          return new Response("{}", { status: 200 });
        },
        ctxBlank,
        (ctx) => performRefreshTokenExchange(ctx, "rt_abc", { label: "refresh" }),
      ),
    ).rejects.toThrow(/requires a client_secret/);
    expect(called).toBe(false);
  });

  it("refuses client_secret_basic with a BLANK secret", async () => {
    const ctxBlank: RefreshContext = {
      tokenEndpoint: "https://idp.example.com/token",
      clientId: "my-client-id",
      clientSecret: "",
      tokenEndpointAuthMethod: "client_secret_basic",
    };
    let called = false;
    await expect(
      withStub(
        async () => {
          called = true;
          return new Response("{}", { status: 200 });
        },
        ctxBlank,
        (ctx) => performRefreshTokenExchange(ctx, "rt_abc", { label: "refresh" }),
      ),
    ).rejects.toThrow(/requires a client_secret/);
    expect(called).toBe(false);
  });
});

describe("performRefreshTokenExchange — RFC 8707 resource (AFPS §8.6)", () => {
  async function refreshBody(resource?: string): Promise<URLSearchParams> {
    let body = "";
    await withStub(
      async (_url, init) => {
        body = init?.body as string;
        return new Response(JSON.stringify({ access_token: "new", token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { ...ctx, ...(resource !== undefined ? { resource } : {}) },
      (c) => performRefreshTokenExchange(c, "rt_abc", { label: "refresh" }),
    );
    return new URLSearchParams(body);
  }

  it("sends the resource the token was requested for", async () => {
    const body = await refreshBody("https://forge.example.com/mcp");
    expect(body.getAll("resource")).toEqual(["https://forge.example.com/mcp"]);
    expect(body.get("grant_type")).toBe("refresh_token");
  });

  it("sends no resource when none was requested", async () => {
    expect((await refreshBody()).has("resource")).toBe(false);
  });
});

describe("performRefreshTokenExchange — failure classification", () => {
  it("classifies HTTP 400 invalid_grant as revoked", async () => {
    const err = await captureError(
      responding(
        () =>
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("revoked");
    expect((err as RefreshError).status).toBe(400);
  });

  it("classifies HTTP 401 invalid_client as client_rejected", async () => {
    const err = await captureError(
      responding(
        () =>
          new Response(JSON.stringify({ error: "invalid_client" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("client_rejected");
  });

  it("classifies HTTP 5xx as transient", async () => {
    const err = await captureError(
      responding(
        () =>
          new Response(JSON.stringify({ error: "server_error" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("transient");
  });

  it("classifies a network throw as transient", async () => {
    const err = await captureError((async () => {
      throw new TypeError("ConnectionRefused");
    }) as unknown as typeof fetch);
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("transient");
  });

  it("classifies a malformed/non-JSON 400 body as transient (NOT revoked)", async () => {
    const err = await captureError(
      responding(
        () =>
          new Response("<html>Bad Request</html>", {
            status: 400,
            headers: { "Content-Type": "text/html" },
          }),
      ),
    );
    expect(err).toBeInstanceOf(RefreshError);
    // A 400 we cannot parse as `{error:"invalid_grant"}` must not be
    // treated as a dead refresh token — that would force a needless reconnect.
    expect((err as RefreshError).kind).toBe("transient");
  });

  it("attaches the parse failure as the cause of a non-JSON 2xx body", async () => {
    // Delete-to-fail: without `{ cause }` the thrown error says only
    // "<label> failed: non-JSON response". The read already consumed
    // the stream at that point, so the `body` field built for this cannot be
    // filled in and the SyntaxError is the only description of what came back.
    const err = await captureError(
      responding(
        () =>
          new Response("<html>gateway</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      ),
    );
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).message).toBe("refresh failed: non-JSON response");
    expect((err as RefreshError).kind).toBe("transient");
    expect((err as RefreshError).cause).toBeInstanceOf(SyntaxError);
    expect((err as RefreshError).status).toBe(200);
  });

  it("refuses a 2xx body past the token-response cap without parsing it", async () => {
    const huge = JSON.stringify({ access_token: "x", padding: "a".repeat(600 * 1024) });
    const err = await captureError(responding(() => new Response(huge, { status: 200 })));
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("transient");
    expect((err as RefreshError).cause).toBeInstanceOf(RangeError);
  });
});

// A 2xx whose body carries no `access_token` is a FAILED refresh dressed as a
// success — never "ok" with the caller's current token spliced in, which would
// clear `needsReconnection` and the failure streak on a dead credential. A
// 2xx RFC 6749 §5.2 error object is classified like a non-2xx one.
describe("performRefreshTokenExchange — a 2xx without access_token is a failure", () => {
  function respondingJson(body: unknown): typeof fetch {
    return responding(
      () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
  }

  it("classifies 200 + invalid_grant as revoked", async () => {
    const err = await captureError(respondingJson({ error: "invalid_grant" }));
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("revoked");
    expect((err as RefreshError).status).toBe(200);
    expect((err as RefreshError).message).toContain("invalid_grant");
  });

  // GitHub answers a dead refresh token with this. Only the standard
  // `invalid_grant` declares a credential dead, so it stays transient — but
  // the IdP's code must reach the message instead of a generic parse failure.
  it("classifies 200 + a non-standard error code as transient, naming the code", async () => {
    const TOKEN = "ghr_0123456789abcdefABCDEF0123456789abcd";
    const body = {
      error: "bad_refresh_token",
      error_description: `The refresh token ${TOKEN} is invalid`,
    };
    const err = await captureError(respondingJson(body));
    expect(err).toBeInstanceOf(RefreshError);
    const e = err as RefreshError;
    expect(e.kind).toBe("transient");
    expect(e.status).toBe(200);
    expect(e.message).toContain("bad_refresh_token");
    expect(e.message).toContain("[redacted]");
    expect(e.message).not.toContain(TOKEN);
    expect(JSON.parse(e.body!)).toEqual(body);
  });

  it("classifies an empty 200 body as transient rather than reusing the previous token", async () => {
    const err = await captureError(respondingJson({}));
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("transient");
    expect((err as RefreshError).status).toBe(200);
    expect((err as RefreshError).message).toContain("access_token");
  });

  it("throws on a 200 that only rotates the refresh token", async () => {
    const err = await captureError(respondingJson({ refresh_token: "rt_new", expires_in: 3600 }));
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).kind).toBe("transient");
  });

  // The counterpart that must KEEP working: RFC 6749 §6 lets the server omit
  // `refresh_token` to mean "keep the one you have", and non-rotating providers
  // (Google, Slack, GitHub) rely on it. Only the access-token fallback was the
  // silent substitution.
  it("still preserves the caller's refresh token when the response omits it", async () => {
    const { parsed } = await performRefreshTokenExchange(
      { ...ctx, fetchImpl: respondingJson({ access_token: "at_new", expires_in: 3600 }) },
      "rt_abc",
      { label: "refresh" },
    );
    expect(parsed.accessToken).toBe("at_new");
    expect(parsed.refreshToken).toBe("rt_abc");
  });
});

describe("performTokenRequest — a general token request", () => {
  const CUSTOM = { grant_type: "urn:example:grant", subject_token: "s&t=1" };

  /** Send `grant` and return the request the stub received. */
  async function sent(
    base: RefreshContext,
    grant: Record<string, string>,
  ): Promise<{ url: string; headers: Headers; body: URLSearchParams }> {
    let captured: { url: string; headers: Headers; body: URLSearchParams } | undefined;
    const stub = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = {
        url: String(url),
        headers: new Headers(init?.headers),
        body: new URLSearchParams(init?.body as string),
      };
      return Response.json({ access_token: "at_new" });
    }) as unknown as typeof fetch;
    await performTokenRequest({ ...base, fetchImpl: stub }, grant, { label: "login" });
    return captured!;
  }

  it("client_secret_basic: the grant alone in the body, credentials in the Basic header", async () => {
    const req = await sent({ ...ctx, tokenEndpointAuthMethod: "client_secret_basic" }, CUSTOM);
    expect(req.url).toBe("https://idp.example.com/token");
    expect(req.headers.get("Authorization")).toBe(`Basic ${btoa("client-id:client-secret")}`);
    expect(req.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect([...req.body]).toEqual(Object.entries(CUSTOM));
  });

  it("client_secret_post: client_id and client_secret appended to the grant", async () => {
    const req = await sent(ctx, CUSTOM);
    expect(req.headers.get("Authorization")).toBeNull();
    expect([...req.body]).toEqual([
      ...Object.entries(CUSTOM),
      ["client_id", "client-id"],
      ["client_secret", "client-secret"],
    ]);
  });

  it("none: client_id alone appended to the grant", async () => {
    const req = await sent(
      { ...ctx, clientSecret: "", tokenEndpointAuthMethod: "none" },
      { grant_type: "refresh_token", refresh_token: "rt_x" },
    );
    expect(req.headers.get("Authorization")).toBeNull();
    expect([...req.body]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", "rt_x"],
      ["client_id", "client-id"],
    ]);
  });

  it("adds the resource the token is requested for", async () => {
    const req = await sent({ ...ctx, resource: "https://api.example.com" }, CUSTOM);
    expect(req.body.get("resource")).toBe("https://api.example.com");
  });

  for (const owned of [
    "client_id",
    "client_secret",
    "client_assertion",
    "client_assertion_type",
    "resource",
  ]) {
    it(`refuses a grant carrying ${owned} without sending anything`, async () => {
      let calls = 0;
      const stub = (async () => {
        calls++;
        return Response.json({ access_token: "at_new" });
      }) as unknown as typeof fetch;
      const err = await performTokenRequest(
        { ...ctx, fetchImpl: stub },
        { ...CUSTOM, [owned]: "x" },
        { label: "login" },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(RefreshError);
      expect((err as Error).message).toContain(owned);
      expect(calls).toBe(0);
    });
  }

  it("refuses a grant without grant_type without sending anything", async () => {
    let calls = 0;
    const stub = (async () => {
      calls++;
      return Response.json({ access_token: "at_new" });
    }) as unknown as typeof fetch;
    const err = await performTokenRequest(
      { ...ctx, fetchImpl: stub },
      { refresh_token: "rt" },
      { label: "login" },
    ).catch((e: unknown) => e);
    expect((err as Error).message).toContain("grant_type");
    expect(err).not.toBeInstanceOf(RefreshError);
    expect(calls).toBe(0);
  });

  it("keeps keepRefreshToken only when the response omits refresh_token", async () => {
    const run = (body: Record<string, unknown>, keepRefreshToken?: string) =>
      performTokenRequest({ ...ctx, fetchImpl: responding(() => Response.json(body)) }, CUSTOM, {
        label: "login",
        keepRefreshToken,
      });
    expect((await run({ access_token: "at" }, "rt_kept")).parsed.refreshToken).toBe("rt_kept");
    expect(
      (await run({ access_token: "at", refresh_token: "rt_new" }, "rt_kept")).parsed.refreshToken,
    ).toBe("rt_new");
    expect((await run({ access_token: "at" })).parsed.refreshToken).toBeUndefined();
  });

  it("classifies failures as a refresh does", async () => {
    const kind = (status: number, body: unknown) =>
      performTokenRequest(
        { ...ctx, fetchImpl: responding(() => Response.json(body, { status })) },
        CUSTOM,
        { label: "login" },
      ).catch((e: unknown) => (e as RefreshError).kind);
    expect(await kind(400, { error: "invalid_grant" })).toBe("revoked");
    expect(await kind(401, { error: "invalid_client" })).toBe("client_rejected");
    expect(await kind(400, { error: "invalid_scope" })).toBe("misconfigured");
    expect(await kind(503, { error: "temporarily_unavailable" })).toBe("transient");
  });
});

describe("performTokenRequest — credentials entered for another authorization server", () => {
  const grant = { grant_type: "refresh_token", refresh_token: "rt_abc" };
  const recorded = { issuer: "https://idp.example.com", tokenOrigin: "https://idp.example.com" };

  async function send(server: Partial<RefreshContext>) {
    let sent = 0;
    const outcome = await performTokenRequest(
      {
        ...ctx,
        ...server,
        fetchImpl: asFetch(async () => {
          sent += 1;
          return Response.json({ access_token: "AT" });
        }),
      },
      grant,
      { label: "refresh" },
    ).catch((e: unknown) => e);
    return { outcome, sent };
  }

  it("sends nothing, and blames the client", async () => {
    for (const server of [
      { registeredAt: recorded, tokenEndpoint: "https://other.example.com/token" },
      { registeredAt: recorded, issuer: "https://idp.example.com/realms/b" },
    ]) {
      const { outcome, sent } = await send(server);
      expect(sent).toBe(0);
      expect(outcome).toBeInstanceOf(RefreshError);
      expect(outcome).toMatchObject({
        kind: "client_rejected",
        oauthError: "oauth_client_server_changed",
      });
    }
  });

  it("sends the request to the server they were entered for", async () => {
    const { outcome, sent } = await send({ registeredAt: recorded, issuer: recorded.issuer });
    expect(sent).toBe(1);
    expect(outcome).toMatchObject({ parsed: { accessToken: "AT" } });
  });
});
