// SPDX-License-Identifier: Apache-2.0

/**
 * `discoverRemoteIntegration` against scripted servers shaped like the live
 * ones (Notion, Linear, Sentry, Atlassian, an SSE server, an open server). The
 * fetch is injected; the hosts are on the operator allowlist so the egress
 * pre-check needs no DNS.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { createMcpHttpClient, type AppstrateToolDefinition } from "@appstrate/mcp-transport";
import {
  forgetProtocolEras,
  legacyMcpHandler,
  modernMcpHandler,
  MODERN_PROTOCOL_VERSION,
  type McpHandler,
} from "@appstrate/mcp-transport/testing";
import { matchesAuthorizedUriSpec } from "@appstrate/afps-shared/authorized-uris";
import { isConnectionOptional, type IntegrationManifest } from "@appstrate/core/integration";
import { ApiError } from "../../../src/lib/errors.ts";
import {
  discoverRemoteIntegration,
  hostDisplayName,
} from "../../../src/services/integration-discovery.ts";

type Route = (req: Request) => Response | Promise<Response>;

const HOSTS = [
  "mcp.notion.test",
  "mcp.noiss.test",
  "mcp.linear.test",
  "mcp.sentry.test",
  "mcp.prmoffline.test",
  "mcp.atlassian.test",
  "mcp.apikey.test",
  "mcp.legacy.test",
  "mcp.legacyauth.test",
  "mcp.asana.test",
  "mcp.bound.test",
  "mcp.redirect.test",
  "mcp.elsewhere.test",
  "mcp.open.test",
  "www.html.test",
  "mcp.manual.test",
  "mcp.scopes.test",
  "mcp.down.test",
  "mcp.reset.test",
  "mcp.notbearer.test",
  "mcp.blocked.test",
  "mcp.slow.test",
  "mcp.modern.test",
  "mcp.cimd.test",
  "mcp.cimdlocal.test",
  "mcp.openlegacy.test",
  "mcp.openmodern.test",
  "mcp.gated.test",
  "mcp.gatedlegacy.test",
  "mcp.dual.test",
  "mcp.retry.test",
  "mcp.big.test",
  "mcp.toolsbasic.test",
  "mcp.tools5xx.test",
  "mcp.toolsbig.test",
  "mcp.both5xx.test",
  "mcp.offline.test",
  "mcp.nopkce.test",
  "mcp.manualnopkce.test",
  "mcp.busymetadata.test",
  "mcp.prm-outage.test",
  "mcp.prm-missing.test",
  "mcp.noscope.test",
  "mcp.guessoffline.test",
  "mcp.guessempty.test",
  "mcp.lazy.test",
  "mcp.lazyroot.test",
  "mcp.lazyother.test",
  "mcp.lazynone.test",
  "mcp.lazy5xx.test",
  "mcp.lazyas5xx.test",
  "mcp.lazyslow.test",
  "mcp.lazyget.test",
  "mcp.lazyblocked.test",
  "mcp.lazymanual.test",
  "mcp.lazyslowas.test",
  "tenant.auth.test",
];

let previousAllowlist: string | undefined;
beforeAll(() => {
  previousAllowlist = process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
  process.env.EGRESS_ALLOW_INTERNAL_HOSTS = HOSTS.join(",");
  resetEnvCache();
});
afterAll(() => {
  if (previousAllowlist === undefined) delete process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
  else process.env.EGRESS_ALLOW_INTERNAL_HOSTS = previousAllowlist;
  resetEnvCache();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const unauthorized = (challenge: string) =>
  new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": challenge } });

/** Routes keyed `METHOD url`; anything else is a 404. Records every request. */
function fakeFetch(routes: Record<string, Route>) {
  const seen: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = new Request(String(input), init);
    const key = `${req.method} ${req.url}`;
    seen.push(key);
    const route = routes[key];
    return route ? route(req) : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

/** Every POST refused with a bare Bearer challenge, no metadata: the API-key guess. */
const protectedAnywhere = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  new Request(String(input), init).method === "POST"
    ? unauthorized("Bearer")
    : new Response("not found", { status: 404 })) as typeof fetch;

/** A protected MCP server publishing RFC 9728 metadata and an RFC 8414 document. */
function protectedServer(
  host: string,
  opts: {
    challengeScope?: string;
    prm?: Record<string, unknown>;
    registration?: boolean;
    cimd?: boolean;
    path?: string;
    /** The authorization server's own `scopes_supported`. */
    asScopes?: string[];
    /** RFC 9207 `authorization_response_iss_parameter_supported` (default true). */
    iss?: boolean;
    /** `code_challenge_methods_supported: ["S256"]` (default true). */
    pkce?: boolean;
  } = {},
): Record<string, Route> {
  const origin = `https://${host}`;
  const path = opts.path ?? "/mcp";
  const prmUrl = `${origin}/.well-known/oauth-protected-resource${path}`;
  const scope = opts.challengeScope === undefined ? "" : `, scope="${opts.challengeScope}"`;
  return {
    [`POST ${origin}${path}`]: () => unauthorized(`Bearer resource_metadata="${prmUrl}"${scope}`),
    [`GET ${prmUrl}`]: () =>
      json({ resource: `${origin}${path}`, authorization_servers: [origin], ...opts.prm }),
    [`GET ${origin}/.well-known/oauth-authorization-server`]: () =>
      json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(opts.pkce === false ? {} : { code_challenge_methods_supported: ["S256"] }),
        ...(opts.registration === false ? {} : { registration_endpoint: `${origin}/register` }),
        ...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
        ...(opts.iss === false ? {} : { authorization_response_iss_parameter_supported: true }),
        ...(opts.asScopes ? { scopes_supported: opts.asScopes } : {}),
      }),
  };
}

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("discoverRemoteIntegration", () => {
  it("proposes a public-client oauth2 auth and the published name (Notion)", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.notion.test", {
        challengeScope: "default",
        prm: {
          scopes_supported: ["default"],
          resource_name: "Notion MCP (Beta)",
          resource_documentation: "https://developers.notion.test/mcp",
          resource_policy_uri: "https://notion.test/privacy",
        },
      }),
    );
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.notion.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(proposal.manifest).toEqual({
      display_name: "Notion MCP (Beta)",
      name: "@acme/notion",
      documentation: "https://developers.notion.test/mcp",
      privacy_policies: ["https://notion.test/privacy"],
      source: {
        kind: "remote",
        remote: { url: "https://mcp.notion.test/mcp", transport: "streamable-http" },
      },
      auths: {
        oauth: {
          type: "oauth2",
          token_endpoint_auth_method: "none",
          required_scopes: ["default"],
          scope_catalog: [{ value: "default", label: "default" }],
          authorized_uris: ["https://mcp.notion.test/mcp"],
          delivery: {
            http: {
              in: "header",
              name: "Authorization",
              prefix: "Bearer ",
              value: "{$credential.access_token}",
            },
          },
          _meta: {
            "dev.appstrate/oauth": { scope_separator: " " },
            "dev.appstrate/auth": { required: true },
          },
        },
      },
    });
    expect(proposal.provenance).toEqual({
      "/display_name": "detected",
      "/name": "guessed",
      "/source/remote/transport": "guessed",
      "/auths/oauth": "detected",
      "/documentation": "detected",
      "/privacy_policies": "detected",
    });
    expect(proposal.warnings).toEqual([]);
    expect(proposal.iconSource).toBeNull();
  });

  it("warns before saving that a server without PKCE S256 cannot be connected", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.nopkce.test", { pkce: false }));
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.nopkce.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(proposal.warnings.map((w) => w.code)).toEqual(["authorization_server_pkce_unsupported"]);
  });

  it("warns a pre-registered client's author of a server without PKCE, not of a missing iss", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.manualnopkce.test", { registration: false, pkce: false, iss: false }),
    );
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.manualnopkce.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(proposal.warnings.map((w) => w.code)).toEqual([
      "manual_client_required",
      "authorization_server_pkce_unsupported",
    ]);
  });

  it("warns before saving that a server without RFC 9207 iss sends unverifiable responses", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.noiss.test", { iss: false }));
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.noiss.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(proposal.warnings.map((w) => w.code)).toEqual(["authorization_server_iss_unsupported"]);
  });

  it("takes the challenge's scopes as `required_scopes`, the catalog as their union (Linear)", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.linear.test", {
        challengeScope: "read write",
        prm: { scopes_supported: ["read", "write", "admin"] },
      }),
    );
    const { manifest, provenance } = await discoverRemoteIntegration(
      { url: "https://mcp.linear.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["read", "write"]);
    expect(auth.scope_catalog).toEqual([
      { value: "read", label: "read" },
      { value: "write", label: "write" },
      { value: "admin", label: "admin" },
    ]);
    // No `resource_name`: the host names it.
    expect(manifest.display_name).toBe("Linear");
    expect(manifest.name).toBe("@acme/linear");
    expect(provenance["/display_name"]).toBe("guessed");
  });

  it("falls back to scopes_supported without a challenge scope (Sentry)", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.sentry.test", {
        prm: { scopes_supported: ["org:read", "event:write"] },
      }),
    );
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.sentry.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["org:read", "event:write"]);
  });

  it("proposes no offline_access, which connect requests itself when advertised", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.offline.test", {
        prm: { scopes_supported: ["mcp:read", "mcp:invoke"] },
        asScopes: ["openid", "offline_access", "mcp:read", "mcp:invoke"],
      }),
    );
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.offline.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["mcp:read", "mcp:invoke"]);
  });

  it("proposes no offline_access the resource's own metadata lists, as a choice or required", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.prmoffline.test", {
        prm: { scopes_supported: ["mcp:read", "offline_access"] },
        asScopes: ["mcp:read", "offline_access"],
      }),
    );
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.prmoffline.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["mcp:read"]);
    expect(auth.scope_catalog).toEqual([{ label: "mcp:read", value: "mcp:read" }]);
  });

  it("keeps an empty scope list empty, offline_access advertised or not", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.noscope.test", { asScopes: ["openid", "offline_access"] }),
    );
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.noscope.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    // No scope named: the authorization server applies its defaults.
    expect(auth.required_scopes).toEqual([]);
  });

  /** An origin authorization server with DCR and no protected-resource metadata. */
  const guessedOrigin = (host: string, challenge: string) => {
    const origin = `https://${host}`;
    return fakeFetch({
      [`POST ${origin}/mcp`]: () => unauthorized(challenge),
      [`GET ${origin}/.well-known/oauth-authorization-server`]: () =>
        json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          scopes_supported: ["read", "offline_access"],
        }),
    });
  };

  it("proposes no offline_access on a guessed origin server either", async () => {
    const { fetchImpl } = guessedOrigin("mcp.guessoffline.test", 'Bearer scope="read"');
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.guessoffline.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["read"]);
  });

  it("keeps a guessed origin server's empty scope list empty", async () => {
    const { fetchImpl } = guessedOrigin("mcp.guessempty.test", 'Bearer realm="OAuth"');
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.guessempty.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual([]);
  });

  it("drops scopes that are not one RFC 6749 scope token", async () => {
    const { fetchImpl } = fakeFetch(
      protectedServer("mcp.scopes.test", { prm: { scopes_supported: ["ok", 'b"ad', "a\\b"] } }),
    );
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.scopes.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.required_scopes).toEqual(["ok"]);
    expect(auth.scope_catalog).toEqual([{ value: "ok", label: "ok" }]);
  });

  const outageHost = "mcp.prm-outage.test";
  const outageOrigin = `https://${outageHost}`;
  const outageResource = `${outageOrigin}/mcp`;
  const advertisedUrl = `${outageOrigin}/.well-known/oauth-protected-resource/mcp`;

  it.each([
    ['Bearer scope="tools:read"'],
    [`Bearer scope="tools:read", resource_metadata="${outageOrigin}/unavailable"`],
  ])("follows the GET document when POST sends %s and keeps its scopes", async (postChallenge) => {
    const metadataUrl = `${outageOrigin}/metadata/resource`;
    const { fetchImpl, seen } = fakeFetch({
      ...protectedServer(outageHost),
      [`POST ${outageResource}`]: () => unauthorized(postChallenge),
      [`GET ${outageOrigin}/unavailable`]: () => json({}, 503),
      [`GET ${outageResource}`]: () => unauthorized(`Bearer resource_metadata="${metadataUrl}"`),
      [`GET ${metadataUrl}`]: () =>
        json({
          resource: outageResource,
          authorization_servers: [outageOrigin],
          resource_name: "GET-discovered resource",
        }),
      [`GET ${advertisedUrl}`]: () => json({}, 404),
    });
    const { manifest, provenance } = await discoverRemoteIntegration(
      { url: outageResource, orgSlug: "acme" },
      { fetchImpl },
    );
    expect(manifest.display_name).toBe("GET-discovered resource");
    expect(manifest.auths).toMatchObject({ oauth: { required_scopes: ["tools:read"] } });
    expect(provenance["/auths/oauth"]).toBe("detected");
    expect(seen.filter((request) => request === `GET ${metadataUrl}`)).toHaveLength(1);
  });

  it.each([
    ["HTTP 429", () => json({}, 429)],
    ["HTTP 503", () => json({}, 503)],
    [
      "transport failure",
      () => {
        throw new TypeError("connection reset");
      },
    ],
  ] as const)(
    "asks to retry an explicitly advertised resource document after %s",
    async (_, fail) => {
      const { fetchImpl, seen } = fakeFetch({
        [`POST ${outageResource}`]: () =>
          unauthorized(`Bearer resource_metadata="${advertisedUrl}"`),
        [`GET ${advertisedUrl}`]: fail,
      });
      const err = await refusal(
        discoverRemoteIntegration({ url: outageResource, orgSlug: "acme" }, { fetchImpl }),
      );
      expect(err.status).toBe(502);
      expect(err.message).toContain("protected-resource metadata");
      expect(seen.filter((request) => request === `GET ${advertisedUrl}`)).toHaveLength(1);
    },
  );

  it("uses valid root resource metadata after an advertised document returns 503", async () => {
    const { fetchImpl } = fakeFetch({
      ...protectedServer(outageHost, { challengeScope: "read:tools" }),
      [`GET ${advertisedUrl}`]: () => json({}, 503),
      [`GET ${outageOrigin}/.well-known/oauth-protected-resource`]: () =>
        json({ resource: outageOrigin, authorization_servers: [outageOrigin] }),
    });
    const { manifest } = await discoverRemoteIntegration(
      { url: outageResource, orgSlug: "acme" },
      { fetchImpl },
    );
    expect(manifest.auths).toMatchObject({
      oauth: { type: "oauth2", required_scopes: ["read:tools"] },
    });
  });

  it.each([429, 503])(
    "answers 502 when a well-known candidate alone returns %i",
    async (status) => {
      const { fetchImpl } = fakeFetch({
        [`POST ${outageResource}`]: () => unauthorized("Bearer"),
        [`GET ${advertisedUrl}`]: () => json({}, status),
      });
      const err = await refusal(
        discoverRemoteIntegration({ url: outageResource, orgSlug: "acme" }, { fetchImpl }),
      );
      expect(err.status).toBe(502);
      expect(err.message).toContain("protected-resource metadata");
    },
  );

  it("keeps the API-key fallback when the advertised resource document is absent", async () => {
    const url = "https://mcp.prm-missing.test/mcp";
    const { fetchImpl } = fakeFetch({
      [`POST ${url}`]: () =>
        unauthorized('Bearer resource_metadata="https://mcp.prm-missing.test/meta"'),
    });
    const { manifest } = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(manifest.auths).toMatchObject({ primary: { type: "api_key" } });
  });

  it("asks to retry a throttled issuer instead of proposing a manual client", async () => {
    const host = "mcp.busymetadata.test";
    const { fetchImpl } = fakeFetch({
      ...protectedServer(host),
      [`GET https://${host}/.well-known/oauth-authorization-server`]: () => json({}, 429),
    });
    const err = await refusal(
      discoverRemoteIntegration({ url: `https://${host}/mcp`, orgSlug: "acme" }, { fetchImpl }),
    );
    expect(err.status).toBe(502);
    expect(err.message).toContain("Retry");
  });

  it("names the issuer and warns when the server offers no dynamic registration", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.manual.test", { registration: false }));
    const { manifest, warnings } = await discoverRemoteIntegration(
      { url: "https://mcp.manual.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.token_endpoint_auth_method).toBe("client_secret_post");
    expect(auth.issuer).toBe("https://mcp.manual.test");
    // A pre-registered client's connect takes the token's audience from the manifest.
    expect(auth.resource).toBe("https://mcp.manual.test/mcp");
    // A protected server's auth is not one its metadata alone suggests.
    expect(warnings.map((w) => w.code)).toEqual(["manual_client_required"]);
  });

  describe("a server accepting only client metadata documents (CIMD, no DCR)", () => {
    const withAppUrl = async <T>(appUrl: string, fn: () => Promise<T>): Promise<T> => {
      const previous = process.env.APP_URL;
      process.env.APP_URL = appUrl;
      resetEnvCache();
      try {
        return await fn();
      } finally {
        if (previous === undefined) delete process.env.APP_URL;
        else process.env.APP_URL = previous;
        resetEnvCache();
      }
    };

    it("proposes a public client when the instance can serve its document", async () => {
      const { fetchImpl } = fakeFetch(
        protectedServer("mcp.cimd.test", { registration: false, cimd: true }),
      );
      const { manifest, warnings } = await withAppUrl("https://appstrate.example.com", () =>
        discoverRemoteIntegration(
          { url: "https://mcp.cimd.test/mcp", orgSlug: "acme" },
          { fetchImpl },
        ),
      );
      const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
      expect(auth.token_endpoint_auth_method).toBe("none");
      expect(warnings).toEqual([]);
    });

    it("asks for a manual client on an instance no server can fetch from (localhost)", async () => {
      const { fetchImpl } = fakeFetch(
        protectedServer("mcp.cimdlocal.test", { registration: false, cimd: true }),
      );
      const { manifest, warnings } = await withAppUrl("http://localhost:3000", () =>
        discoverRemoteIntegration(
          { url: "https://mcp.cimdlocal.test/mcp", orgSlug: "acme" },
          { fetchImpl },
        ),
      );
      const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
      expect(auth.token_endpoint_auth_method).toBe("client_secret_post");
      expect(warnings.map((w) => w.code)).toEqual(["manual_client_required"]);
    });
  });

  it("guesses oauth2 on the origin's server without protected-resource metadata (Atlassian)", async () => {
    const origin = "https://mcp.atlassian.test";
    const { fetchImpl } = fakeFetch({
      [`POST ${origin}/v1/mcp`]: () => unauthorized('Bearer realm="OAuth", error="invalid_token"'),
      [`GET ${origin}/.well-known/oauth-authorization-server`]: () =>
        json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
        }),
    });
    const { manifest, provenance } = await discoverRemoteIntegration(
      { url: `${origin}/v1/mcp`, orgSlug: "acme" },
      { fetchImpl },
    );
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.issuer).toBe(origin);
    expect(auth.token_endpoint_auth_method).toBe("none");
    expect(provenance["/auths/oauth"]).toBe("guessed");
  });

  it("guesses a Bearer API key, shaped as the editor's, when nothing describes the auth", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.apikey.test/mcp": () => unauthorized("Bearer"),
    });
    const { manifest, provenance } = await discoverRemoteIntegration(
      { url: "https://mcp.apikey.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(manifest.auths).toEqual({
      primary: {
        type: "api_key",
        authorized_uris: ["https://mcp.apikey.test/mcp"],
        credentials: {
          schema: {
            type: "object",
            properties: {
              api_key: {
                type: "string",
                writeOnly: true,
              },
            },
            required: ["api_key"],
          },
        },
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.api_key}",
          },
        },
        _meta: { "dev.appstrate/auth": { required: true } },
      },
    });
    expect(provenance["/auths/primary"]).toBe("guessed");
  });

  it("refuses a 401 that asks for no Bearer credential", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.notbearer.test/mcp": () => unauthorized('Basic realm="admin"'),
    });
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.notbearer.test/mcp", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect(err.code).toBe("not_an_mcp_server");
    const bare = fakeFetch({
      "POST https://mcp.notbearer.test/mcp": () => new Response("no", { status: 403 }),
    });
    const bareErr = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.notbearer.test/mcp", orgSlug: "acme" },
        { fetchImpl: bare.fetchImpl },
      ),
    );
    expect(bareErr.code).toBe("not_an_mcp_server");
  });

  it("guesses the SSE transport from an /sse path", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.asana.test", { path: "/sse" }));
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.asana.test/sse", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(manifest.source).toEqual({
      kind: "remote",
      remote: { url: "https://mcp.asana.test/sse", transport: "sse" },
    });
    // The SSE server names the endpoint its messages go to: the credential keeps the origin.
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    expect(auth.authorized_uris).toEqual(["https://mcp.asana.test/**"]);
  });

  describe("a Streamable HTTP server's credential, bounded to its endpoint", () => {
    const echo: AppstrateToolDefinition = {
      descriptor: { name: "echo", inputSchema: { type: "object" } },
      handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };

    /** The platform's MCP client against `handler` at `url`: every URL it requested. */
    const requestedUrls = async (url: string, handler: McpHandler): Promise<string[]> => {
      forgetProtocolEras();
      const requested: string[] = [];
      const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        requested.push(req.url);
        return handler(req);
      }) as typeof fetch;
      const client = await createMcpHttpClient(url, { fetch: fetchImpl, bearerToken: "tok" });
      try {
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
        expect((await client.callTool({ name: "echo", arguments: {} })).content).toEqual([
          { type: "text", text: "ok" },
        ]);
      } finally {
        await client.close();
      }
      return requested;
    };

    for (const [url, bound] of [
      ["https://mcp.bound.test/mcp", "https://mcp.bound.test/mcp"],
      ["https://mcp.bound.test/mcp/", "https://mcp.bound.test/mcp/"],
      [
        "https://mcp.bound.test/mcp?tenant=acme&region=eu",
        "https://mcp.bound.test/mcp?tenant=acme&region=eu",
      ],
      ["https://mcp.bound.test", "https://mcp.bound.test/"],
      // Spelled as WHATWG serialises it: a query on a bare origin would read as its authority.
      ["https://mcp.bound.test?tenant=acme", "https://mcp.bound.test/?tenant=acme"],
      ["https://MCP.bound.test:443/v1/mcp", "https://mcp.bound.test/v1/mcp"],
    ] as const) {
      it(`bounds it to ${url} exactly, which every request of the platform's client matches`, async () => {
        const { manifest } = await discoverRemoteIntegration(
          { url, orgSlug: "acme" },
          { fetchImpl: protectedAnywhere },
        );
        const auth = (manifest.auths as Record<string, Record<string, unknown>>).primary!;
        expect(auth.authorized_uris).toEqual([bound]);
        for (const handler of [
          modernMcpHandler({ tools: [echo] }),
          legacyMcpHandler({ tools: [echo] }),
          // A session (`Mcp-Session-Id` rides a header), its answers as event streams.
          legacyMcpHandler({ tools: [echo], stateful: true, sse: true }),
        ]) {
          const requested = await requestedUrls(url, handler);
          expect(requested.length).toBeGreaterThan(1);
          expect(requested.filter((target) => !matchesAuthorizedUriSpec(bound, target))).toEqual(
            [],
          );
        }
        // Nothing else on the server's origin.
        for (const sibling of [
          "https://mcp.bound.test/api/v1/me",
          "https://mcp.bound.test/mcp/other",
          "https://mcp.bound.test/mcp?tenant=other",
        ]) {
          if (sibling !== bound) expect(matchesAuthorizedUriSpec(bound, sibling)).toBe(false);
        }
      });
    }
  });

  it("proposes the URL as WHATWG serialises it, the address saved and bounded", async () => {
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://MCP.bound.test:443/v1/mcp#section", orgSlug: "acme" },
      { fetchImpl: protectedAnywhere },
    );
    expect((manifest.source as { remote: { url: string } }).remote.url).toBe(
      "https://mcp.bound.test/v1/mcp",
    );
  });

  it("keeps the origin as the bound of an endpoint whose URL holds a `*`, a wildcard there", async () => {
    const url = "https://mcp.bound.test/mcp/*";
    const { manifest } = await discoverRemoteIntegration(
      { url, orgSlug: "acme" },
      { fetchImpl: protectedAnywhere },
    );
    expect((manifest.source as { remote: { url: string } }).remote.url).toBe(url);
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).primary!;
    expect(auth.authorized_uris).toEqual(["https://mcp.bound.test/**"]);
  });

  describe("an endpoint reached through a redirect", () => {
    const redirect = (status: number, location: string) => () =>
      new Response(null, { status, headers: { Location: location } });
    const authOf = (manifest: Record<string, unknown>, key: string) =>
      (manifest.auths as Record<string, Record<string, unknown>>)[key]!;

    for (const status of [307, 308]) {
      it(`proposes the endpoint a same-origin ${status} leads to, bounded to it`, async () => {
        const { fetchImpl } = fakeFetch({
          "POST https://mcp.redirect.test/mcp": redirect(status, "/mcp/"),
          "POST https://mcp.redirect.test/mcp/": () => unauthorized("Bearer"),
        });
        const { manifest } = await discoverRemoteIntegration(
          { url: "https://mcp.redirect.test/mcp", orgSlug: "acme" },
          { fetchImpl },
        );
        expect(manifest.source).toEqual({
          kind: "remote",
          remote: { url: "https://mcp.redirect.test/mcp/", transport: "streamable-http" },
        });
        expect(authOf(manifest, "primary").authorized_uris).toEqual([
          "https://mcp.redirect.test/mcp/",
        ]);
      });
    }

    it("keeps the URL given when the redirect leaves its origin", async () => {
      const { fetchImpl } = fakeFetch({
        "POST https://mcp.redirect.test/cross": redirect(307, "https://mcp.elsewhere.test/mcp"),
        "POST https://mcp.elsewhere.test/mcp": () => unauthorized("Bearer"),
      });
      const { manifest } = await discoverRemoteIntegration(
        { url: "https://mcp.redirect.test/cross", orgSlug: "acme" },
        { fetchImpl },
      );
      expect((manifest.source as { remote: { url: string } }).remote.url).toBe(
        "https://mcp.redirect.test/cross",
      );
      expect(authOf(manifest, "primary").authorized_uris).toEqual([
        "https://mcp.redirect.test/cross",
      ]);
    });

    it("judges RFC 9728 metadata against the endpoint that answered, not the URL given", async () => {
      const discover = async (resource: string) => {
        const { fetchImpl } = fakeFetch({
          ...protectedServer("mcp.redirect.test", {
            path: "/v2/mcp",
            prm: { resource },
          }),
          "POST https://mcp.redirect.test/old": redirect(308, "/v2/mcp"),
        });
        return discoverRemoteIntegration(
          { url: "https://mcp.redirect.test/old", orgSlug: "acme" },
          { fetchImpl },
        );
      };
      const answered = await discover("https://mcp.redirect.test/v2/mcp");
      expect(answered.provenance["/auths/oauth"]).toBe("detected");
      expect(authOf(answered.manifest, "oauth").authorized_uris).toEqual([
        "https://mcp.redirect.test/v2/mcp",
      ]);
      // A document naming the URL given describes another resource: the origin's server is guessed.
      const given = await discover("https://mcp.redirect.test/old");
      expect(given.provenance["/auths/oauth"]).toBe("guessed");
    });
  });

  it("falls back to the SSE GET on a 405, and reads its challenge", async () => {
    const { fetchImpl, seen } = fakeFetch({
      "POST https://mcp.legacyauth.test/events": () => new Response(null, { status: 405 }),
      "GET https://mcp.legacyauth.test/events": () => unauthorized("Bearer"),
    });
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.legacyauth.test/events", orgSlug: "acme" },
      { fetchImpl },
    );
    expect((manifest.source as { remote: { transport: string } }).remote.transport).toBe("sse");
    // The era probe, the legacy `initialize`, then the SSE transport's GET.
    expect(seen.slice(0, 3)).toEqual([
      "POST https://mcp.legacyauth.test/events",
      "POST https://mcp.legacyauth.test/events",
      "GET https://mcp.legacyauth.test/events",
    ]);
  });

  it("proposes an open SSE server without auths (endpoint event, no challenge)", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.legacy.test/sse": () => new Response(null, { status: 405 }),
      "GET https://mcp.legacy.test/sse": () =>
        new Response("event: endpoint\ndata: /messages?session=1\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
    });
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.legacy.test/sse", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(proposal.manifest.auths).toBeUndefined();
    expect(proposal.manifest.source).toEqual({
      kind: "remote",
      remote: { url: "https://mcp.legacy.test/sse", transport: "sse" },
    });
    expect(Object.keys(proposal.provenance).some((key) => key.startsWith("/auths"))).toBe(false);
  });

  /** Serves `handler` at `url`, every JSON-RPC method outside `open` behind a Bearer challenge. */
  const mcpAt = (url: string, handler: McpHandler, open: string[] = []) => {
    const seen: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(String(input), init);
      if (req.url !== url) return new Response("not found", { status: 404 });
      const text = req.method === "POST" ? await req.text() : "";
      const method = text ? (JSON.parse(text) as { method?: string }).method : undefined;
      // The MCP exchange only: the auth metadata and icon lookups are other requests.
      if (req.method === "POST") seen.push(`POST ${method ?? ""}`.trim());
      if (method !== undefined && !open.includes(method) && !method.startsWith("notifications/")) {
        return unauthorized(`Bearer resource_metadata="${new URL(url).origin}/.well-known/none"`);
      }
      return handler(
        new Request(req.url, {
          method: req.method,
          headers: req.headers,
          ...(text ? { body: text } : {}),
        }),
      );
    }) as typeof fetch;
    return { fetchImpl, seen };
  };
  const echo: AppstrateToolDefinition = {
    descriptor: { name: "echo", inputSchema: { type: "object" } },
    handler: async () => ({ content: [] }),
  };
  const identity = {
    name: "acme-mcp",
    version: "3.1.0",
    title: "Acme Tracker",
    description: "Tracks acme.",
    websiteUrl: "https://acme.example/",
  };

  it("proposes an open legacy Streamable HTTP server as unauthenticated (AFPS §7.2)", async () => {
    const url = "https://mcp.openlegacy.test/mcp";
    const { fetchImpl } = mcpAt(url, legacyMcpHandler({ tools: [echo] }), [
      "server/discover",
      "initialize",
      "tools/list",
    ]);
    const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(proposal.manifest.auths).toBeUndefined();
    expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
  });

  it("proposes an open modern-only server as unauthenticated", async () => {
    const url = "https://mcp.openmodern.test/mcp";
    const { fetchImpl, seen } = mcpAt(url, modernMcpHandler({ tools: [echo] }), [
      "server/discover",
      "tools/list",
    ]);
    const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(proposal.manifest.auths).toBeUndefined();
    expect(seen).toEqual(["POST server/discover", "POST tools/list"]);
  });

  it("proposes an open server's URL exactly as pasted, a secret-looking segment included", async () => {
    const url = "https://mcp.openmodern.test/3f9c2a7b1e6d4c8a9b0f5e2d7c1a8b4e/mcp";
    const { fetchImpl } = mcpAt(url, modernMcpHandler({ tools: [echo] }), [
      "server/discover",
      "tools/list",
    ]);
    const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(proposal.manifest.source).toEqual({
      kind: "remote",
      remote: { url, transport: "streamable-http" },
    });
    expect(proposal.manifest.auths).toBeUndefined();
  });

  it("probes first with the 2026-07-28 version header", async () => {
    let header = null as string | null;
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.modern.test/mcp": (req) => {
        header = req.headers.get("mcp-protocol-version");
        return unauthorized("Bearer");
      },
    });
    await discoverRemoteIntegration(
      { url: "https://mcp.modern.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(header).toBe(MODERN_PROTOCOL_VERSION);
  });

  it("reads a modern server's server/discover before its credential (no initialize)", async () => {
    const url = "https://mcp.gated.test/mcp";
    const { fetchImpl, seen } = mcpAt(
      url,
      modernMcpHandler({ tools: [echo], serverInfo: identity }),
      ["server/discover"],
    );
    const { manifest, provenance } = await discoverRemoteIntegration(
      { url, orgSlug: "acme" },
      { fetchImpl },
    );
    expect(seen).toEqual(["POST server/discover", "POST tools/list"]);
    expect(manifest).toMatchObject({
      display_name: "Acme Tracker",
      name: "@acme/gated",
      description: "Tracks acme.",
      homepage: "https://acme.example/",
      source: { kind: "remote", remote: { url, transport: "streamable-http" } },
    });
    expect(provenance).toMatchObject({
      "/display_name": "detected",
      "/description": "detected",
      "/homepage": "detected",
      "/source/remote/transport": "detected",
    });
    expect(Object.keys(manifest.auths as object)).toEqual(["primary"]);
  });

  it("reads a legacy server's initialize before its credential", async () => {
    const url = "https://mcp.gatedlegacy.test/mcp";
    const { fetchImpl } = mcpAt(url, legacyMcpHandler({ tools: [echo], serverInfo: identity }), [
      "server/discover",
      "initialize",
    ]);
    const { manifest } = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(manifest).toMatchObject({
      display_name: "Acme Tracker",
      homepage: "https://acme.example/",
    });
  });

  it("stays modern with a dual-era server", async () => {
    const url = "https://mcp.dual.test/mcp";
    const { fetchImpl, seen } = mcpAt(
      url,
      modernMcpHandler({
        tools: [echo],
        serverInfo: identity,
        legacy: legacyMcpHandler({ tools: [echo] }),
      }),
      ["server/discover", "initialize"],
    );
    const { manifest } = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(manifest.display_name).toBe("Acme Tracker");
    expect(seen).not.toContain("POST initialize");
  });

  it("retries a probe refused as UnsupportedProtocolVersion with the version it lists", async () => {
    const url = "https://mcp.retry.test/mcp";
    const { fetchImpl, seen } = mcpAt(
      url,
      modernMcpHandler({ tools: [echo], serverInfo: identity, refuseFirst: 1 }),
      ["server/discover"],
    );
    const { manifest } = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(manifest.display_name).toBe("Acme Tracker");
    expect(seen).toEqual(["POST server/discover", "POST server/discover", "POST tools/list"]);
  });

  it("answers 502 for a handshake answer past the probe's bound", async () => {
    const result = { protocolVersion: "2025-11-25", instructions: "x".repeat(2 * 1024 * 1024) };
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.big.test/mcp": () => json({ jsonrpc: "2.0", id: 1, result }),
    });
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.big.test/mcp", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  /** An open legacy server whose `tools/list` is answered by `tools` instead. */
  const openThenTools = (url: string, tools: (req: Request) => Response | Promise<Response>) => {
    const legacy = legacyMcpHandler({ tools: [echo] });
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(String(input), init);
      if (req.url !== url) return new Response("not found", { status: 404 });
      const text = req.method === "POST" ? await req.text() : "";
      const rebuilt = new Request(req.url, {
        method: req.method,
        headers: req.headers,
        ...(text ? { body: text } : {}),
      });
      return text.includes('"tools/list"') ? tools(rebuilt) : legacy(rebuilt);
    }) as typeof fetch;
  };

  it("reads the tools ask like the probe: a non-Bearer 401 is not an MCP server", async () => {
    const url = "https://mcp.toolsbasic.test/mcp";
    const fetchImpl = openThenTools(url, () => unauthorized('Basic realm="x"'));
    const err = await refusal(discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl }));
    expect(err.code).toBe("not_an_mcp_server");
  });

  it.each([429, 503])("answers 502 when tools/list returns %i", async (status) => {
    const url = "https://mcp.tools5xx.test/mcp";
    const fetchImpl = openThenTools(url, () => new Response("down", { status }));
    const err = await refusal(discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl }));
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  it("takes a first tools page past the probe's bound as an open server's answer", async () => {
    const url = "https://mcp.toolsbig.test/mcp";
    const fetchImpl = openThenTools(url, async (req) => {
      const { id } = (await req.json()) as { id: number };
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "x",
              description: "y".repeat(2 * 1024 * 1024),
              inputSchema: { type: "object" },
            },
          ],
        },
      });
    });
    const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
    expect(proposal.manifest.auths).toBeUndefined();
  });

  /**
   * An open legacy server at `url` (its connect and `tools/list` answered); `routes` serve the rest,
   * a request to `url` itself included when they name it.
   */
  const openServerWith = (url: string, routes: Record<string, Route>) => {
    const legacy = legacyMcpHandler({ tools: [echo] });
    const others = fakeFetch(routes);
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(String(input), init);
      if (req.url !== url || routes[`${req.method} ${req.url}`])
        return others.fetchImpl(input, init);
      const text = req.method === "POST" ? await req.text() : "";
      return legacy(
        new Request(req.url, {
          method: req.method,
          headers: req.headers,
          ...(text ? { body: text } : {}),
        }),
      );
    }) as typeof fetch;
    return { fetchImpl, seen: others.seen };
  };

  /** An RFC 8414 document for `issuer` offering dynamic client registration and PKCE S256. */
  const asMetadata = (issuer: string) =>
    json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });

  /** The RFC 9728 well-known requests among `seen`, in order. */
  const wellKnownRequests = (seen: string[]) =>
    seen.filter((key) => key.includes("/.well-known/oauth-protected-resource"));

  describe("an open server publishing RFC 9728 metadata (tools listed anonymously, calls gated)", () => {
    it("proposes the detected oauth2 auth from the path-suffixed well-known document, required as on a challenge", async () => {
      const url = "https://mcp.lazy.test/mcp";
      const issuer = "https://tenant.auth.test";
      const { fetchImpl, seen } = openServerWith(url, {
        "GET https://mcp.lazy.test/.well-known/oauth-protected-resource/mcp": () =>
          json({
            resource: url,
            authorization_servers: [`${issuer}/`],
            scopes_supported: ["browsers:read", "browsers:operate"],
            bearer_methods_supported: ["header"],
          }),
        [`GET ${issuer}/.well-known/oauth-authorization-server`]: () => asMetadata(issuer),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toEqual({
        oauth: {
          type: "oauth2",
          token_endpoint_auth_method: "none",
          required_scopes: ["browsers:read", "browsers:operate"],
          scope_catalog: [
            { value: "browsers:read", label: "browsers:read" },
            { value: "browsers:operate", label: "browsers:operate" },
          ],
          authorized_uris: ["https://mcp.lazy.test/mcp"],
          delivery: {
            http: {
              in: "header",
              name: "Authorization",
              prefix: "Bearer ",
              value: "{$credential.access_token}",
            },
          },
          _meta: {
            "dev.appstrate/oauth": { scope_separator: " " },
            "dev.appstrate/auth": { required: true },
          },
        },
      });
      // An optional connection is opted into, never proposed.
      expect(proposal.manifest._meta).toBeUndefined();
      expect(isConnectionOptional(proposal.manifest as IntegrationManifest)).toBe(false);
      expect(proposal.provenance["/auths/oauth"]).toBe("detected");
      expect(proposal.provenance["/source/remote/transport"]).toBe("detected");
      // The auth stands on its metadata alone, and the warning says how to opt in.
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_from_metadata"]);
      const [optIn] = proposal.warnings;
      expect(optIn!.message).toContain(
        `set _meta["dev.appstrate/connection"] to { "optional": true } and _meta["dev.appstrate/auth"].required to false on the auth`,
      );
      // Opting in as the warning says yields a manifest the write rule accepts.
      const auth = (proposal.manifest.auths as Record<string, Record<string, unknown>>).oauth!;
      const optedIn = {
        ...proposal.manifest,
        auths: {
          oauth: {
            ...auth,
            _meta: {
              ...(auth._meta as Record<string, unknown>),
              "dev.appstrate/auth": { required: false },
            },
          },
        },
        _meta: { "dev.appstrate/connection": { optional: true } },
      };
      expect(isConnectionOptional(optedIn as unknown as IntegrationManifest)).toBe(true);
      // The path-suffixed location is read first, and suffices.
      expect(wellKnownRequests(seen)).toEqual([
        "GET https://mcp.lazy.test/.well-known/oauth-protected-resource/mcp",
      ]);
    });

    it("ignores a root document identifying only the origin (another API of the host)", async () => {
      const url = "https://mcp.lazyroot.test/mcp";
      const origin = "https://mcp.lazyroot.test";
      const { fetchImpl, seen } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource`]: () =>
          json({
            resource: origin,
            authorization_servers: [origin],
            scopes_supported: ["read"],
            resource_name: "Lazy Root",
          }),
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () => asMetadata(origin),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toBeUndefined();
      expect(proposal.manifest.display_name).not.toBe("Lazy Root");
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
      expect(wellKnownRequests(seen)).toEqual([
        `GET ${origin}/.well-known/oauth-protected-resource/mcp`,
        `GET ${origin}/.well-known/oauth-protected-resource`,
      ]);
      expect(seen).not.toContain(`GET ${origin}/.well-known/oauth-authorization-server`);
    });

    it("follows the metadata a 401 to the endpoint's GET advertises", async () => {
      const url = "https://mcp.lazyget.test/mcp";
      const origin = "https://mcp.lazyget.test";
      const advertised = `${origin}/meta/prm`;
      const { fetchImpl, seen } = openServerWith(url, {
        [`GET ${url}`]: () => unauthorized(`Bearer resource_metadata="${advertised}"`),
        [`GET ${advertised}`]: () =>
          json({ resource: url, authorization_servers: [origin], scopes_supported: ["read"] }),
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () => asMetadata(origin),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toMatchObject({
        oauth: { type: "oauth2", token_endpoint_auth_method: "none", required_scopes: ["read"] },
      });
      expect(proposal.provenance["/auths/oauth"]).toBe("detected");
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_from_metadata"]);
      expect(wellKnownRequests(seen)).toEqual([]);
    });

    it("proposes the auth of metadata naming a blocked authorization server, with its warning", async () => {
      const url = "https://mcp.lazyblocked.test/mcp";
      const { fetchImpl, seen } = openServerWith(url, {
        "GET https://mcp.lazyblocked.test/.well-known/oauth-protected-resource/mcp": () =>
          json({ resource: url, authorization_servers: ["https://10.0.0.1"] }),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      // The server published that it is protected: the auth stands, unconnectable as advertised.
      expect(proposal.manifest.auths).toMatchObject({
        oauth: { type: "oauth2", resource: url, token_endpoint_auth_method: "client_secret_post" },
      });
      expect(proposal.provenance["/auths/oauth"]).toBe("detected");
      expect(proposal.warnings.map((w) => w.code)).toEqual([
        "authorization_server_blocked",
        "authentication_from_metadata",
      ]);
      expect(seen.some((key) => key.includes("10.0.0.1"))).toBe(false);
    });

    it("declares the resource of a pre-registered client, its warnings before the metadata one", async () => {
      const url = "https://mcp.lazymanual.test/mcp";
      const origin = "https://mcp.lazymanual.test";
      const { fetchImpl } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource/mcp`]: () =>
          json({ resource: url, authorization_servers: [origin], scopes_supported: ["read"] }),
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () =>
          json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            code_challenge_methods_supported: ["S256"],
          }),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toMatchObject({
        oauth: {
          type: "oauth2",
          issuer: origin,
          resource: url,
          token_endpoint_auth_method: "client_secret_post",
        },
      });
      expect(proposal.warnings.map((w) => w.code)).toEqual([
        "manual_client_required",
        "authentication_from_metadata",
      ]);
    });

    it("ignores a document whose resource names another server", async () => {
      const url = "https://mcp.lazyother.test/mcp";
      const origin = "https://mcp.lazyother.test";
      const { fetchImpl } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource/mcp`]: () =>
          json({ resource: "https://elsewhere.test/mcp", authorization_servers: [origin] }),
        [`GET ${origin}/.well-known/oauth-protected-resource`]: () =>
          json({ resource: "https://elsewhere.test", authorization_servers: [origin] }),
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () => asMetadata(origin),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toBeUndefined();
      expect(Object.keys(proposal.provenance).some((key) => key.startsWith("/auths"))).toBe(false);
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
    });

    it("keeps an open server without metadata unauthenticated, never guessing an auth", async () => {
      const url = "https://mcp.lazynone.test/mcp";
      const origin = "https://mcp.lazynone.test";
      // An origin authorization server alone is the challenge path's guess, not a reason here.
      const { fetchImpl, seen } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () => asMetadata(origin),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toBeUndefined();
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
      expect(wellKnownRequests(seen)).toEqual([
        `GET ${origin}/.well-known/oauth-protected-resource/mcp`,
        `GET ${origin}/.well-known/oauth-protected-resource`,
      ]);
      expect(seen).not.toContain(`GET ${origin}/.well-known/oauth-authorization-server`);
    });

    it("still proposes the open server when its metadata cannot be read", async () => {
      const url = "https://mcp.lazy5xx.test/mcp";
      const origin = "https://mcp.lazy5xx.test";
      const { fetchImpl } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource/mcp`]: () => json({}, 503),
        [`GET ${origin}/.well-known/oauth-protected-resource`]: () => json({}, 500),
      });
      const proposal = await discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl });
      expect(proposal.manifest.auths).toBeUndefined();
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
    });

    it("answers 502 when the server's metadata names an unreadable authorization server", async () => {
      const url = "https://mcp.lazyas5xx.test/mcp";
      const origin = "https://mcp.lazyas5xx.test";
      const { fetchImpl } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource/mcp`]: () =>
          json({ resource: url, authorization_servers: [origin] }),
        [`GET ${origin}/.well-known/oauth-authorization-server`]: () => json({}, 503),
        [`GET ${origin}/.well-known/openid-configuration`]: () => json({}, 503),
      });
      // Its metadata declared it protected: not an open server for want of its issuer.
      const err = await refusal(discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl }));
      expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
      expect(err.message).toContain("authorization server metadata");
    });

    it("still proposes the open server when the metadata lookup outlasts the deadline", async () => {
      const url = "https://mcp.lazyslow.test/mcp";
      const { fetchImpl } = openServerWith(url, {});
      const wellKnown = (target: string) => target.includes("oauth-protected-resource");
      const slow = hanging(fetchImpl, wellKnown);
      // The deadline passes exactly when the lookup reaches its first well-known location.
      const deadline = new AbortController();
      const proposal = await discoverRemoteIntegration(
        { url, orgSlug: "acme" },
        {
          fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (wellKnown(String(input))) deadline.abort(new Error("deadline"));
            return slow(input, init);
          }) as typeof fetch,
          signal: deadline.signal,
        },
      );
      expect(deadline.signal.aborted).toBe(true);
      expect(proposal.manifest.auths).toBeUndefined();
      expect(proposal.warnings.map((w) => w.code)).toEqual(["authentication_not_detected"]);
    });

    it("answers 502 when the deadline cuts the authorization server lookup of a matching document", async () => {
      const url = "https://mcp.lazyslowas.test/mcp";
      const origin = "https://mcp.lazyslowas.test";
      const { fetchImpl } = openServerWith(url, {
        [`GET ${origin}/.well-known/oauth-protected-resource/mcp`]: () =>
          json({ resource: url, authorization_servers: [origin] }),
      });
      const asLookup = (target: string) =>
        target.includes("/.well-known/oauth-authorization-server");
      const slow = hanging(fetchImpl, asLookup);
      const deadline = new AbortController();
      const err = await refusal(
        discoverRemoteIntegration(
          { url, orgSlug: "acme" },
          {
            fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
              if (asLookup(String(input))) deadline.abort(new Error("deadline"));
              return slow(input, init);
            }) as typeof fetch,
            signal: deadline.signal,
          },
        ),
      );
      expect(deadline.signal.aborted).toBe(true);
      // Its metadata declared it protected: never an open server for want of time.
      expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
      expect(err.message).toContain("authorization server metadata");
    });
  });

  it.each([429, 503])(
    "answers 502 when the probe and initialize both answer %i",
    async (status) => {
      const { fetchImpl, seen } = fakeFetch({
        "POST https://mcp.both5xx.test/mcp": () => new Response("down", { status }),
      });
      const err = await refusal(
        discoverRemoteIntegration(
          { url: "https://mcp.both5xx.test/mcp", orgSlug: "acme" },
          { fetchImpl },
        ),
      );
      expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
      expect(seen).toEqual([
        "POST https://mcp.both5xx.test/mcp",
        "POST https://mcp.both5xx.test/mcp",
      ]);
    },
  );

  it.each([429, 503])("answers 502 when the SSE probe returns %i", async (status) => {
    const url = "https://mcp.legacyauth.test/events";
    const { fetchImpl } = fakeFetch({
      [`POST ${url}`]: () => new Response(null, { status: 405 }),
      [`GET ${url}`]: () => new Response(null, { status }),
    });
    const err = await refusal(discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl }));
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  it("falls back to the SSE GET past a generic JSON-RPC error on a 405", async () => {
    const { fetchImpl, seen } = fakeFetch({
      "POST https://mcp.legacyauth.test/events": () =>
        json(
          { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
          405,
        ),
      "GET https://mcp.legacyauth.test/events": () => unauthorized("Bearer"),
    });
    const { manifest } = await discoverRemoteIntegration(
      { url: "https://mcp.legacyauth.test/events", orgSlug: "acme" },
      { fetchImpl },
    );
    expect((manifest.source as { remote: { transport: string } }).remote.transport).toBe("sse");
    expect(seen.slice(0, 3)).toEqual([
      "POST https://mcp.legacyauth.test/events",
      "POST https://mcp.legacyauth.test/events",
      "GET https://mcp.legacyauth.test/events",
    ]);
  });

  it("refuses a 400 that carries no JSON-RPC error", async () => {
    for (const body of ["bad request", JSON.stringify({ error: "bad" }), ""]) {
      const { fetchImpl } = fakeFetch({
        "POST https://mcp.modern.test/mcp": () => new Response(body, { status: 400 }),
      });
      const err = await refusal(
        discoverRemoteIntegration(
          { url: "https://mcp.modern.test/mcp", orgSlug: "acme" },
          { fetchImpl },
        ),
      );
      expect(err.code).toBe("not_an_mcp_server");
    }
  });

  it("names only the origin in a refusal: a path or query may carry a secret", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://www.html.test/mcp?key=s3cret": () =>
        new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    });
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://www.html.test/mcp?key=s3cret", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect(err.code).toBe("not_an_mcp_server");
    expect(err.message).toContain("https://www.html.test");
    expect(err.message).not.toContain("s3cret");
  });

  it("refuses a URL that is not an MCP server", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://www.html.test/": () =>
        new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    });
    const err = await refusal(
      discoverRemoteIntegration({ url: "https://www.html.test/", orgSlug: "acme" }, { fetchImpl }),
    );
    expect({ status: err.status, code: err.code }).toEqual({
      status: 422,
      code: "not_an_mcp_server",
    });
  });

  it("answers 502 when the server cannot be reached", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.down.test/mcp", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  it("answers 502 when the answer's body fails mid-read", async () => {
    const { fetchImpl } = fakeFetch({
      "POST https://mcp.reset.test/mcp": () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message\n"));
              controller.error(new Error("connection reset"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    });
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.reset.test/mcp", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  it("warns that a blocked authorization server was not read", async () => {
    const { fetchImpl, seen } = fakeFetch({
      ...protectedServer("mcp.blocked.test"),
      "GET https://mcp.blocked.test/.well-known/oauth-protected-resource/mcp": () =>
        json({
          resource: "https://mcp.blocked.test/mcp",
          authorization_servers: ["https://10.0.0.1"],
        }),
    });
    const { warnings } = await discoverRemoteIntegration(
      { url: "https://mcp.blocked.test/mcp", orgSlug: "acme" },
      { fetchImpl },
    );
    expect(warnings.map((w) => w.code)).toEqual(["authorization_server_blocked"]);
    expect(seen.some((key) => key.includes("10.0.0.1"))).toBe(false);
  });

  /** Answers like `inner`, except the URLs `hangs` names, which wait for their signal. */
  const hanging = (inner: typeof fetch, hangs: (url: string) => boolean) =>
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      hangs(String(input))
        ? new Promise<Response>((_, reject) => {
            const signal = init!.signal!;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason));
          })
        : inner(input, init)) as typeof fetch;

  it("answers 502 when the auth metadata outlasts the deadline", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.slow.test"));
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.slow.test/mcp", orgSlug: "acme" },
        {
          fetchImpl: hanging(fetchImpl, (url) => url.includes("oauth-protected-resource")),
          signal: AbortSignal.timeout(50),
        },
      ),
    );
    expect({ status: err.status, code: err.code }).toEqual({ status: 502, code: "bad_gateway" });
  });

  it("proposes without an icon when only the icon outlasts the deadline", async () => {
    const { fetchImpl } = fakeFetch(protectedServer("mcp.slow.test"));
    const proposal = await discoverRemoteIntegration(
      { url: "https://mcp.slow.test/mcp", orgSlug: "acme" },
      {
        fetchImpl: hanging(fetchImpl, (url) => new URL(url).pathname === "/"),
        signal: AbortSignal.timeout(50),
      },
    );
    expect(proposal.iconSource).toBeNull();
    expect(Object.keys(proposal.manifest.auths as object)).toEqual(["oauth"]);
  });

  it("refuses a private address and plain http before any request", async () => {
    const { fetchImpl, seen } = fakeFetch({});
    for (const url of ["https://10.0.0.1/mcp", "http://mcp.example.com/mcp"]) {
      const err = await refusal(discoverRemoteIntegration({ url, orgSlug: "acme" }, { fetchImpl }));
      expect({ status: err.status, param: err.param }).toEqual({ status: 400, param: "url" });
    }
    expect(seen).toEqual([]);
  });

  it("tells an unresolvable host from a private address", async () => {
    const { fetchImpl, seen } = fakeFetch({});
    const err = await refusal(
      discoverRemoteIntegration(
        { url: "https://mcp.nowhere.invalid/mcp", orgSlug: "acme" },
        { fetchImpl },
      ),
    );
    expect({ status: err.status, param: err.param, detail: err.message }).toEqual({
      status: 400,
      param: "url",
      detail: "The host of the URL could not be resolved.",
    });
    expect(seen).toEqual([]);
  });
});

describe("hostDisplayName", () => {
  it("capitalises the registrable label", () => {
    expect(hostDisplayName("https://mcp.notion.com/mcp")).toBe("Notion");
    expect(hostDisplayName("https://mcp.example.co.uk/mcp")).toBe("Example");
    expect(hostDisplayName("https://localhost:3000/mcp")).toBe("Localhost");
    expect(hostDisplayName("http://127.0.0.1:3000/mcp")).toBe("127.0.0.1");
  });
});
