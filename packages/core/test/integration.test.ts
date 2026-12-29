// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS integration manifest schema + install-time helper tests.
 *
 * Covers: source kinds (local/remote/api); oauth2 discovery + manual; api_key
 * / basic / custom + credentials; delivery http/env/files; connect.login
 * outputs + §7.7 gating; tools_policy metadata; the Appstrate cross-field
 * superRefine rules; validateManifest dispatch; and every exported helper.
 */

import { describe, it, expect } from "bun:test";
import {
  httpPlacementRefusal,
  integrationManifestSchema,
  platformOwnName,
  platformToolName,
  type IntegrationManifest,
  API_CALL_TOOL_NAME,
  getAppstrateOAuthMeta,
  getConnectToolNames,
  getDeclaredToolNames,
  getApiCallConfigs,
  getAvailableScopes,
  connectableAuthKeysForAgent,
  requiredScopesForAgent,
  partitionScopesByAuthCatalog,
  scopesContributedByTools,
  expandScopesGranted,
  scopesNotCovered,
  scopesUnrequested,
  isIdentityScope,
  missingScopesForConnection,
  validateAgentIntegrationScopes,
  RESERVED_INTEGRATION_UPLOAD_PROTOCOLS,
  readDefaultTools,
  resolveEffectiveToolSelection,
  authRequiredScopes,
  defaultConnectionScopes,
  resolveIntegrationToolCatalog,
  apiCallGrant,
  selectedApiCallConfigs,
  findNonSnakeCaseIdentityClaimKeys,
  findCleartextInjectedCredentials,
  findUnboundedInjectedCredentials,
  findUnevaluableExpressions,
  findUnexposedDefaultTools,
  connectToolName,
  findInvalidConnectMeta,
  findUnsupportedRemoteTransport,
  hiddenToolNames,
  findInvalidScopeTokens,
  scopeTokenSchema,
  acquiresByConnectLogin,
  isUnauthenticatedIntegration,
  findConnectionlessVariables,
  findInvalidConnectionRequirement,
  findInvalidReplacement,
  replacedByIntegration,
  isConnectionOptional,
  connectionRequirement,
  declaredConnectionRequirement,
  manifestHasRequiredAuth,
  AUTH_META_KEY,
  CONNECTION_META_KEY,
  getLocalServer,
  getDeclaredLocalToolDefinitions,
  findInvalidLocalToolSchemas,
  findPartlyDeclaredToolSchemas,
  getLocalServerTools,
  getLocalServerEnv,
  type LocalServer,
  PLATFORM_META_KEY,
  PLATFORM_INTEGRATION_ID,
  selectsPlatformLog,
  isRuntimeBoundIntegration,
  providesWorkspace,
  isPartOfRun,
  findRuntimeBinding,
  findWorkspaceMountCollisions,
  declaresSizedRunner,
  requestsProxyNetwork,
  RUNNER_META_KEY,
  getIntegrationSourceKind,
  getRemoteSource,
} from "../src/integration.ts";
import { validateManifest, metaSchema } from "../src/validation.ts";
import { MCP_TOOL_NAME_MAX_LENGTH } from "@appstrate/afps-shared/mcp-naming";

/** A `local` source: the MCP server is declared inline and shipped in the integration archive. */
const LOCAL_SOURCE = {
  kind: "local",
  server: {
    type: "node",
    entry_point: "server/index.ts",
    mcp_config: { command: "node", args: ["server/index.ts"] },
  },
};

// ─────────────────────────────────────────────
// Fixture helpers
// ─────────────────────────────────────────────

/** A minimal valid AFPS integration with a single oauth2 auth + http delivery. */
function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "@official/gmail",
    version: "1.0.0",
    type: "integration",
    schema_version: "0.1",
    display_name: "Gmail",
    source: { kind: "remote", remote: { url: "https://gmail/mcp", transport: "streamable-http" } },
    auths: {
      oauth: {
        type: "oauth2",
        issuer: "https://accounts.google.com",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        authorized_uris: ["https://gmail.googleapis.com/**"],
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.access_token}",
          },
        },
      },
    },
    ...overrides,
  };
}

function parse(raw: Record<string, unknown>): IntegrationManifest {
  return integrationManifestSchema.parse(raw);
}

function errorPaths(raw: Record<string, unknown>): string[] {
  const r = integrationManifestSchema.safeParse(raw);
  if (r.success) return [];
  return r.error.issues.map((i) => i.path.join("."));
}

// ─────────────────────────────────────────────
// Happy paths — source kinds
// ─────────────────────────────────────────────

describe("integrationManifestSchema — source kinds", () => {
  it("accepts a remote source", () => {
    const r = integrationManifestSchema.safeParse(baseManifest());
    expect(r.success).toBe(true);
  });

  it("accepts a local source declaring its server inline", () => {
    const r = integrationManifestSchema.safeParse(baseManifest({ source: LOCAL_SOURCE }));
    expect(r.success).toBe(true);
  });

  it("accepts a local source with an advisory tools catalog and literal env", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        source: {
          kind: "local",
          server: {
            ...LOCAL_SOURCE.server,
            mcp_config: { command: "node", env: { MODE: "fast" } },
            tools: [{ name: "search", description: "Search" }],
          },
        },
      }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects a local source whose server is not declared in full", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        source: { kind: "local", server: { type: "node" } },
      }),
    );
    expect(r.success).toBe(false);
  });

  it("accepts a none source (no MCP backing)", () => {
    const r = integrationManifestSchema.safeParse(baseManifest({ source: { kind: "none" } }));
    expect(r.success).toBe(true);
  });

  it("rejects an unknown source kind", () => {
    const r = integrationManifestSchema.safeParse(baseManifest({ source: { kind: "ftp" } }));
    expect(r.success).toBe(false);
  });

  it("rejects a missing source", () => {
    const m = baseManifest();
    delete m.source;
    expect(errorPaths(m)).toContain("source");
  });
});

// ─────────────────────────────────────────────
// OAuth2 — discovery + manual
// ─────────────────────────────────────────────

describe("integrationManifestSchema — oauth2 discovery + manual", () => {
  it("validates known Appstrate extension fields and preserves foreign metadata", () => {
    const manifest = baseManifest();
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    auth._meta = {
      "dev.appstrate/auth": { required: "yes" },
      "dev.appstrate/oauth": { scope_separator: 12 },
    };
    const invalid = integrationManifestSchema.safeParse(manifest);
    expect(invalid.success).toBe(false);
    expect(invalid.error?.issues.map((issue) => issue.path)).toContainEqual([
      "auths",
      "oauth",
      "_meta",
      "dev.appstrate/auth",
      "required",
    ]);
    auth._meta = {
      "dev.appstrate/auth": { required: false, future_hint: 5 },
      "example.net/metadata": { enabled: true },
    };
    const valid = integrationManifestSchema.safeParse(manifest);
    expect(valid.success).toBe(true);
    expect(valid.data?.auths?.oauth?._meta).toEqual(auth._meta);
  });

  it("reads new_connection_params as a map of strings", () => {
    const manifest = baseManifest();
    const auth = (manifest.auths as Record<string, Record<string, unknown>>).oauth!;
    auth._meta = { "dev.appstrate/oauth": { new_connection_params: { prompt: "select_account" } } };
    expect(integrationManifestSchema.safeParse(manifest).success).toBe(true);
    expect(getAppstrateOAuthMeta(auth)?.new_connection_params).toEqual({
      prompt: "select_account",
    });
    auth._meta = { "dev.appstrate/oauth": { new_connection_params: { prompt: ["consent"] } } };
    expect(integrationManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("accepts oauth2 with issuer only (discovery-first)", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    delete auths.oauth!.authorization_endpoint;
    delete auths.oauth!.token_endpoint;
    auths.oauth!.issuer = "https://accounts.google.com";
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("accepts oauth2 with manual endpoints and no issuer", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    delete auths.oauth!.issuer;
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("rejects oauth2 with neither issuer nor endpoints on a non-remote source", () => {
    // §7.3 issuer-or-endpoints rule applies to non-remote sources. Use a local
    // source so the rule is in force (a remote source waives it — see below).
    const m = baseManifest({
      source: LOCAL_SOURCE,
    });
    const auths = m.auths as Record<string, Record<string, unknown>>;
    delete auths.oauth!.issuer;
    delete auths.oauth!.authorization_endpoint;
    delete auths.oauth!.token_endpoint;
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("accepts oauth2 with neither issuer nor endpoints on a remote source (§7.3 waiver, 0.6.0)", () => {
    // A remote MCP server discovers its authorization server at connect time
    // from `source.remote.url` (RFC 9728 → RFC 8414), so its oauth2 auth MAY
    // omit both issuer and explicit endpoints. baseManifest() is a remote source.
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    delete auths.oauth!.issuer;
    delete auths.oauth!.authorization_endpoint;
    delete auths.oauth!.token_endpoint;
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("accepts RFC 8414 fields: resource, code_challenge_methods_supported, authorization_params", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.resource = "https://gmail.googleapis.com";
    auths.oauth!.code_challenge_methods_supported = ["S256"];
    auths.oauth!.authorization_params = { access_type: "offline" };
    auths.oauth!.token_endpoint_auth_method = "client_secret_post";
    auths.oauth!.identity_claims = { account_id: "$.sub", email: "$.email" };
    auths.oauth!.required_identity_claims = ["sub"];
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// OAuth2 — first token by `connect.login` (AFPS §7.7)
// ─────────────────────────────────────────────

const TOKEN_ENDPOINT = "https://idp.example.com/oauth/token";

/** A none-source oauth2 auth acquiring its first token from a submitted refresh token. */
function oauth2LoginManifest(login: Record<string, unknown> = {}): Record<string, unknown> {
  return baseManifest({
    source: { kind: "none" },
    auths: {
      oauth: {
        type: "oauth2",
        token_endpoint: TOKEN_ENDPOINT,
        token_endpoint_auth_method: "none",
        credentials: {
          schema: {
            type: "object",
            properties: { refresh_token: { type: "string" } },
            required: ["refresh_token"],
          },
        },
        connect: {
          login: {
            request: {
              method: "POST",
              url: TOKEN_ENDPOINT,
              content_type: "application/x-www-form-urlencoded",
              body: "grant_type=refresh_token&refresh_token={{refresh_token}}",
            },
            ...login,
          },
        },
        authorized_uris: ["https://api.example.com/**"],
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.access_token}",
          },
        },
      },
    },
  });
}

describe("integrationManifestSchema — oauth2 connect.login", () => {
  it("accepts a token-request login without outputs, delivering the access token", () => {
    expect(errorPaths(oauth2LoginManifest())).toEqual([]);
  });

  it("refuses a request url other than token_endpoint", () => {
    const m = oauth2LoginManifest({
      request: {
        method: "POST",
        url: "https://idp.example.com/other",
        content_type: "application/x-www-form-urlencoded",
        body: "grant_type=refresh_token&refresh_token={{refresh_token}}",
      },
    });
    expect(errorPaths(m)).toEqual(["auths.oauth.connect.login.request.url"]);
  });

  it("refuses outputs on an oauth2 login", () => {
    expect(errorPaths(oauth2LoginManifest({ outputs: { t: "$response.body#/t" } }))).toEqual([
      "auths.oauth.connect.login.outputs",
    ]);
  });

  it("still asks a custom connect.login for outputs", () => {
    const m = oauth2LoginManifest();
    const auth = (m.auths as Record<string, Record<string, unknown>>).oauth!;
    auth.type = "custom";
    delete auth.token_endpoint;
    delete auth.token_endpoint_auth_method;
    auth.delivery = { env: { TOKEN: { value: "{$credential.token}" } } };
    expect(errorPaths(m)).toContain("auths.oauth.connect.login.outputs");
  });
});

describe("acquiresByConnectLogin", () => {
  const auths = (m: Record<string, unknown>) => m.auths as Record<string, Record<string, unknown>>;

  it("is true for an oauth2 auth declaring connect.login", () => {
    expect(acquiresByConnectLogin(auths(oauth2LoginManifest()).oauth!)).toBe(true);
  });

  it("is false for an oauth2 auth without connect.login, and for a custom login", () => {
    expect(acquiresByConnectLogin(auths(baseManifest()).oauth!)).toBe(false);
    expect(acquiresByConnectLogin({ type: "oauth2", connect: { tool: {} } })).toBe(false);
    expect(acquiresByConnectLogin({ type: "custom", connect: { login: { request: {} } } })).toBe(
      false,
    );
  });
});

// ─────────────────────────────────────────────
// Auth types — api_key / basic / custom + credentials
// ─────────────────────────────────────────────

const credSchema = {
  schema: { type: "object", properties: { api_key: { type: "string" } }, required: ["api_key"] },
};

describe("integrationManifestSchema — api_key/basic/custom credentials", () => {
  it("accepts api_key with credentials.schema + env delivery", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        source: { kind: "none" },
        auths: {
          key: {
            type: "api_key",
            credentials: credSchema,
            authorized_uris: ["https://api.example.com/**"],
            delivery: { env: { API_KEY: { value: "{$credential.api_key}", sensitive: true } } },
          },
        },
      }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects api_key without credentials.schema", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        auths: {
          key: {
            type: "api_key",
            authorized_uris: ["https://api.example.com/**"],
            delivery: { env: { API_KEY: { value: "{$credential.api_key}" } } },
          },
        },
      }),
    );
    expect(r.success).toBe(false);
  });

  it("accepts basic auth with credentials + files delivery (octal mode)", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        auths: {
          basic: {
            type: "basic",
            credentials: {
              schema: { type: "object", properties: { user: { type: "string" } } },
            },
            authorized_uris: ["https://api.example.com/**"],
            delivery: {
              files: { "/run/creds/token": { value: "{$credential.user}", mode: "0400" } },
            },
          },
        },
      }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects a file mode that is not octal", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        auths: {
          basic: {
            type: "basic",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api.example.com/**"],
            delivery: { files: { "/run/x": { value: "{$credential.user}", mode: "999" } } },
          },
        },
      }),
    );
    expect(r.success).toBe(false);
  });
});

// ─────────────────────────────────────────────
// Delivery — exclusivity + at-least-one
// ─────────────────────────────────────────────

describe("integrationManifestSchema — delivery rules", () => {
  it("rejects a delivery with no channel", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.delivery = {};
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("rejects http mixed with env (mutually exclusive)", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.delivery = {
      http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
      env: { TOKEN: { value: "{$credential.access_token}" } },
    };
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("install-time error path cites §7.6 on the auths.{key}.delivery field (R8b)", () => {
    // AFPS §7.6 mutex: an auth method MUST NOT mix `http` (proxy
    // injection, server never holds the secret) with `env`/`files` (server
    // holds the secret). The error path MUST surface on the delivery field
    // so the editor lands the user on the right spot.
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.delivery = {
      http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
      env: { TOKEN: { value: "{$credential.access_token}" } },
    };
    const r = integrationManifestSchema.safeParse(m);
    expect(r.success).toBe(false);
    if (!r.success) {
      const issues = r.error.issues;
      const onDelivery = issues.find((i) => i.path.join(".") === "auths.oauth.delivery");
      expect(onDelivery).toBeDefined();
      expect(onDelivery!.message).toMatch(/mutually exclusive|env\/files/);
    }
  });

  it("install-time mutex also rejects http mixed with files (R8b)", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.delivery = {
      http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
      files: { "/run/creds/token": { value: "{$credential.access_token}" } },
    };
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("accepts http with base64 encoding (HTTP Basic vendor pattern)", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        auths: {
          basic: {
            type: "basic",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api.example.com/**"],
            delivery: {
              http: {
                in: "header",
                name: "Authorization",
                prefix: "Basic ",
                value: "{$credential.email}/token:{$credential.api_key}",
                encoding: "base64",
              },
            },
          },
        },
      }),
    );
    expect(r.success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// URI restrictions (Appstrate cross-field rule)
// ─────────────────────────────────────────────

describe("integrationManifestSchema — authorized_uris", () => {
  it("rejects empty authorized_uris unless allow_all_uris", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.authorized_uris = [];
    expect(errorPaths(m)).toContain("auths.oauth.authorized_uris");
  });

  it("accepts empty authorized_uris when allow_all_uris is true", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.authorized_uris = [];
    auths.oauth!.allow_all_uris = true;
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("accepts a missing authorized_uris when allow_all_uris is true", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    delete auths.oauth!.authorized_uris;
    auths.oauth!.allow_all_uris = true;
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

describe("integrationManifestSchema — templated authorized_uris", () => {
  function sshLike(auth: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    return baseManifest({
      source: LOCAL_SOURCE,
      auths: {
        primary: {
          type: "custom",
          authorized_uris: ["ssh://{$credential.host}:{$credential.port}"],
          credentials: {
            schema: {
              type: "object",
              required: ["host", "port"],
              properties: { host: { type: "string" }, port: { type: "string" } },
            },
          },
          delivery: { env: { SSH_HOST: { value: "{$credential.host}" } } },
          ...auth,
        },
      },
      ...extra,
    });
  }

  function entryIssues(raw: Record<string, unknown>): string[] {
    const r = integrationManifestSchema.safeParse(raw);
    if (r.success) return [];
    return r.error.issues
      .filter((i) => i.path.join(".") === "auths.primary.authorized_uris.0")
      .map((i) => i.message);
  }

  it("accepts fields that are declared and required", () => {
    expect(integrationManifestSchema.safeParse(sshLike()).success).toBe(true);
  });

  it("rejects an undeclared field", () => {
    const issues = entryIssues(
      sshLike({ authorized_uris: ["ssh://{$credential.hostname}:{$credential.port}"] }),
    );
    expect(issues).toEqual([expect.stringContaining("'hostname', which is not a credentials")]);
  });

  it("rejects a declared field that is not required", () => {
    const issues = entryIssues(
      sshLike({
        credentials: {
          schema: {
            type: "object",
            required: ["host"],
            properties: { host: { type: "string" }, port: { type: "string" } },
          },
        },
      }),
    );
    expect(issues).toEqual([expect.stringContaining("'port', which is not listed")]);
  });

  it("rejects a template on an auth declaring connect", () => {
    const issues = entryIssues(
      sshLike({
        connect: {
          login: {
            request: { method: "POST", url: "https://api.example.com/login" },
            success_criteria: [{ condition: "$statusCode == 200" }],
            outputs: { host: "$response.body#/host" },
          },
        },
      }),
    );
    expect(issues).toEqual([expect.stringContaining("forbidden on an auth declaring connect")]);
  });

  it("rejects a template on an oauth2 auth", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.authorized_uris = ["https://{$credential.tenant}.example.com/**"];
    const messages = (integrationManifestSchema.safeParse(m).error?.issues ?? [])
      .filter((i) => i.path.join(".") === "auths.oauth.authorized_uris.0")
      .map((i) => i.message);
    expect(messages).toContainEqual(expect.stringContaining("forbidden on an oauth2 auth"));
  });

  const apiCall = { _meta: { "dev.appstrate/api": { auths: { primary: {} } } } };

  it("accepts an authority template on an auth exposing api_call", () => {
    expect(entryIssues(sshLike({}, apiCall))).toEqual([]);
  });

  it("rejects a placeholder in the path", () => {
    const issues = entryIssues(
      sshLike({ authorized_uris: ["https://api.example.com/tenants/{$credential.host}/**"] }),
    );
    expect(issues).toEqual([expect.stringContaining("only allowed in the host and port")]);
  });

  it("rejects a placeholder in the query", () => {
    const issues = entryIssues(
      sshLike({ authorized_uris: ["https://api.example.com?t={$credential.host}"] }),
    );
    expect(issues).toEqual([expect.stringContaining("only allowed in the host and port")]);
  });

  it("rejects a templated entry without a scheme:// prefix", () => {
    const issues = entryIssues(
      sshLike({ authorized_uris: ["{$credential.host}:{$credential.port}"] }),
    );
    expect(issues).toEqual([expect.stringContaining("without a scheme:// prefix")]);
  });

  it("accepts placeholders in the host with a static path", () => {
    const m = sshLike({
      authorized_uris: ["https://{$credential.host}:{$credential.port}/api/**"],
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  describe("URL form", () => {
    const siteSchema = {
      credentials: {
        schema: {
          type: "object",
          required: ["site_url"],
          properties: { site_url: { type: "string" }, path: { type: "string" } },
        },
      },
    };
    const urlForm = (authorized_uris: string[], auth: Record<string, unknown> = {}) =>
      sshLike({ ...siteSchema, authorized_uris, ...auth }, apiCall);

    for (const pattern of [
      "{$credential.site_url}/**",
      "{$credential.site_url}/api/3/**",
      "{$credential.site_url}",
    ]) {
      it(`accepts ${JSON.stringify(pattern)} on an api_call auth`, () => {
        expect(entryIssues(urlForm([pattern]))).toEqual([]);
      });
    }

    for (const pattern of [
      "x{$credential.site_url}/**",
      "{$credential.site_url}.example.com/**",
      "{$credential.site_url}/{$credential.site_url}",
      "{$credential.site_url}{$credential.site_url}",
    ]) {
      it(`rejects ${JSON.stringify(pattern)}`, () => {
        expect(entryIssues(urlForm([pattern]))).toEqual([
          expect.stringContaining("without a scheme:// prefix"),
        ]);
      });
    }

    it("rejects an undeclared field", () => {
      expect(entryIssues(urlForm(["{$credential.site}/**"]))).toEqual([
        expect.stringContaining("'site', which is not a credentials"),
      ]);
    });

    it("rejects a declared field that is not required", () => {
      expect(entryIssues(urlForm(["{$credential.path}/**"]))).toEqual([
        expect.stringContaining("'path', which is not listed"),
      ]);
    });

    it("rejects the URL form on an auth declaring connect", () => {
      const connect = {
        login: {
          request: { method: "POST", url: "https://api.example.com/login" },
          success_criteria: [{ condition: "$statusCode == 200" }],
          outputs: { site_url: "$response.body#/site_url" },
        },
      };
      expect(entryIssues(urlForm(["{$credential.site_url}/**"], { connect }))).toContainEqual(
        expect.stringContaining("forbidden on an auth declaring connect"),
      );
    });

    it("rejects the URL form on an oauth2 auth", () => {
      const m = baseManifest();
      const auths = m.auths as Record<string, Record<string, unknown>>;
      auths.oauth!.authorized_uris = ["{$credential.site_url}/**"];
      const messages = (integrationManifestSchema.safeParse(m).error?.issues ?? [])
        .filter((i) => i.path.join(".") === "auths.oauth.authorized_uris.0")
        .map((i) => i.message);
      expect(messages).toContainEqual(expect.stringContaining("forbidden on an oauth2 auth"));
    });
  });

  it("leaves untemplated entries unaffected on an api_call auth", () => {
    const m = sshLike(
      { authorized_uris: ["https://api.example.com/**"] },
      { _meta: { "dev.appstrate/api": { auths: { primary: {} } } } },
    );
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// credentials.schema $ref guard (§7.5 / §8.7 SSRF)
// ─────────────────────────────────────────────

describe("integrationManifestSchema — credentials.schema $ref SSRF guard", () => {
  it("rejects an external https $ref nested in credentials.schema (§7.5 / §8.7)", () => {
    // Note: AFPS requires credentials.schema to be a JSON Schema 2020-12
    // object schema (`type: "object" + properties`), so the $ref must live
    // inside a property (not at the root) to reach the SSRF guard at all.
    const m = baseManifest({
      source: { kind: "none" },
      auths: {
        foo: {
          type: "api_key",
          credentials: {
            schema: {
              type: "object",
              properties: {
                token: { $ref: "https://evil.example.com/schema.json" },
              },
            },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery: { env: { API_KEY: { value: "{$credential.token}" } } },
        },
      },
    });
    const r = integrationManifestSchema.safeParse(m);
    expect(r.success).toBe(false);
    if (!r.success) {
      const onRef = r.error.issues.find((i) => i.message.includes("Non-fragment $ref"));
      expect(onRef).toBeDefined();
      expect(onRef!.path.join(".")).toBe("auths.foo.credentials.schema.properties.token.$ref");
    }
  });

  it("rejects a nested external $ref inside credentials.schema", () => {
    const m = baseManifest({
      source: { kind: "none" },
      auths: {
        foo: {
          type: "api_key",
          credentials: {
            schema: {
              type: "object",
              properties: {
                token: { $ref: "http://attacker/token.json" },
              },
            },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery: { env: { API_KEY: { value: "{$credential.token}" } } },
        },
      },
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("accepts a local fragment $ref (#/$defs/Foo)", () => {
    const m = baseManifest({
      source: { kind: "none" },
      auths: {
        foo: {
          type: "api_key",
          credentials: {
            schema: {
              type: "object",
              properties: { token: { $ref: "#/$defs/Token" } },
              $defs: { Token: { type: "string" } },
            },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery: { env: { API_KEY: { value: "{$credential.token}" } } },
        },
      },
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// delivery.http.in install gate (§7.6)
// ─────────────────────────────────────────────

/** A manifest whose one auth, of `type`, is delivered over `http` and is otherwise valid. */
function deliveredOver(type: string, http: Record<string, unknown>): Record<string, unknown> {
  const m = baseManifest();
  const oauth = (m.auths as Record<string, Record<string, unknown>>).oauth!;
  const auth =
    type === "oauth2"
      ? oauth
      : {
          type,
          credentials: { schema: { type: "object", properties: { key: { type: "string" } } } },
          authorized_uris: ["https://api.example.com/**"],
        };
  return {
    ...m,
    auths: { key: { ...auth, delivery: { http: { value: "{$credential.key}", ...http } } } },
  };
}

function issuesOf(raw: Record<string, unknown>): { path: string; message: string }[] {
  const issues = integrationManifestSchema.safeParse(raw).error?.issues ?? [];
  return issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("integrationManifestSchema — delivery.http.in install gate", () => {
  const PLACEMENT = "auths.key.delivery.http.in";

  for (const type of ["api_key", "custom", "oauth2", "basic"]) {
    it(`accepts a header on ${type}`, () => {
      expect(issuesOf(deliveredOver(type, { in: "header", name: "X-Api-Key" }))).toEqual([]);
    });
  }

  for (const type of ["api_key", "custom"]) {
    it(`accepts a query parameter on ${type}`, () => {
      expect(issuesOf(deliveredOver(type, { in: "query", name: "key" }))).toEqual([]);
    });
  }

  it("refuses an access token in the query and gives the header to write", () => {
    expect(issuesOf(deliveredOver("oauth2", { in: "query", name: "access_token" }))).toEqual([
      {
        path: PLACEMENT,
        message: expect.stringContaining(
          'RFC 9700 §4.3.2). Write in: "header", name: "Authorization", prefix: "Bearer "',
        ),
      },
    ]);
  });

  it("refuses HTTP Basic in the query and gives the header to write", () => {
    expect(issuesOf(deliveredOver("basic", { in: "query", name: "auth" }))).toEqual([
      {
        path: PLACEMENT,
        message: expect.stringContaining(
          'RFC 7617). Write in: "header", name: "Authorization", prefix: "Basic ", encoding: "base64"',
        ),
      },
    ]);
  });

  for (const type of ["api_key", "custom", "oauth2", "basic"]) {
    it(`refuses a cookie on ${type} and gives the same cookie as a header`, () => {
      expect(issuesOf(deliveredOver(type, { in: "cookie", name: "sid" }))).toEqual([
        {
          path: PLACEMENT,
          message: expect.stringContaining('Write in: "header", name: "Cookie", prefix: "sid="'),
        },
      ]);
    });
  }

  it("keeps a declared prefix in the header it gives for a cookie", () => {
    const [issue] = issuesOf(deliveredOver("custom", { in: "cookie", name: "sid", prefix: "v1." }));
    expect(issue!.message).toContain('prefix: "sid=v1."');
  });

  it("gives a cookie without a name a placeholder to replace", () => {
    expect(httpPlacementRefusal("custom", { in: "cookie" })).toContain('prefix: "<cookie name>="');
  });

  it("leaves mtls to its own refusal, whatever the placement", () => {
    for (const placement of ["header", "query", "cookie"]) {
      expect(issuesOf(deliveredOver("mtls", { in: placement, name: "x" }))).toEqual([
        { path: "auths.key.delivery.http", message: expect.stringContaining("delivery.files") },
      ]);
    }
  });
});

// ─────────────────────────────────────────────
// delivery.http.prefix install gate (§7.6)
// ─────────────────────────────────────────────

describe("integrationManifestSchema — delivery.http.prefix install gate", () => {
  const withPrefix = (name: string, prefix: string) =>
    baseManifest({
      source: { kind: "none" },
      auths: {
        key: {
          type: "api_key",
          credentials: { schema: { type: "object", properties: {} } },
          authorized_uris: ["https://api.example.com/**"],
          delivery: { http: { in: "header", name, value: "{$credential.api_key}", prefix } },
        },
      },
    });

  it("rejects a bare auth scheme and names the separator-carrying form", () => {
    const r = integrationManifestSchema.safeParse(withPrefix("Authorization", "Bearer"));
    expect(r.success).toBe(false);
    if (!r.success) {
      const onPrefix = r.error.issues.find(
        (i) => i.path.join(".") === "auths.key.delivery.http.prefix",
      );
      expect(onPrefix).toBeDefined();
      expect(onPrefix!.message).toContain('Write "Bearer ".');
    }
  });

  it("rejects a bare scheme in Proxy-Authorization position too", () => {
    expect(
      integrationManifestSchema.safeParse(withPrefix("Proxy-Authorization", "Basic")).success,
    ).toBe(false);
  });

  it("accepts every prefix that already carries its own separator", () => {
    // "Bearer " / "Basic " (canonical schemes), "Token token=" (vendor
    // composite — not a bare token), and "" (no prefix at all).
    for (const prefix of ["Bearer ", "Basic ", "Zoho-oauthtoken ", "Token token=", ""]) {
      expect(integrationManifestSchema.safeParse(withPrefix("Authorization", prefix)).success).toBe(
        true,
      );
    }
  });

  it("leaves a non-auth header's bare prefix alone — there it is a literal", () => {
    expect(integrationManifestSchema.safeParse(withPrefix("Cookie", "session")).success).toBe(true);
  });

  it("leaves a query parameter's prefix alone, even one named like an auth header", () => {
    const http = { in: "query", name: "authorization", prefix: "Bearer" };
    expect(issuesOf(deliveredOver("api_key", http))).toEqual([]);
  });
});

const withClaims = (identity_claims: Record<string, string>) =>
  baseManifest({
    source: { kind: "none" },
    auths: {
      key: {
        type: "api_key",
        credentials: { schema: { type: "object", properties: {} } },
        authorized_uris: ["https://api.example.com/**"],
        delivery: { http: { in: "header", name: "X-Api-Key", value: "{$credential.api_key}" } },
        identity_claims,
      },
    },
  });

describe("integrationManifestSchema — identity_claims JSONPath install gate", () => {
  // The grammar itself is tested in packages/afps-shared/test/jsonpath.test.ts.
  it("accepts a path in the subset and refuses one outside it on the claim's own path", () => {
    expect(integrationManifestSchema.safeParse(withClaims({ a: "$.data[0].id" })).success).toBe(
      true,
    );
    expect(errorPaths(withClaims({ accountId: "$..email" }))).toContain(
      "auths.key.identity_claims.accountId",
    );
  });
});

describe("findNonSnakeCaseIdentityClaimKeys — write-path identity key casing", () => {
  const withLogin = (identity_outputs: string[]) =>
    customWithConnect({
      login: {
        request: { method: "POST", url: "https://x" },
        outputs: {
          token: "$response.body#/token",
          userId: "$response.body#/u",
          user_id: "$response.body#/v",
        },
        identity_outputs,
      },
    });

  it("is not a read-path rule: a stored camelCase manifest still validates", () => {
    expect(validateManifest(withClaims({ accountId: "$.id" })).valid).toBe(true);
    expect(errorPaths(withLogin(["userId"]))).toEqual([]);
  });

  it("names every non-snake_case claim key and login identity output on its own path", () => {
    const found = [
      ...findNonSnakeCaseIdentityClaimKeys(withClaims({ accountId: "$.id", avatar_url: "$.a" })),
      ...findNonSnakeCaseIdentityClaimKeys(withLogin(["user_id", "userId"])),
    ];
    expect(found.map((v) => [v.key, v.path.join(".")])).toEqual([
      ["accountId", "auths.key.identity_claims.accountId"],
      ["userId", "auths.session.connect.login.identity_outputs.1"],
    ]);
    expect(found[0]!.message).toContain("snake_case");
  });

  it("finds nothing on a snake_case manifest or a non-manifest", () => {
    expect(findNonSnakeCaseIdentityClaimKeys(withClaims({ account_id: "$.id" }))).toEqual([]);
    expect(findNonSnakeCaseIdentityClaimKeys(withLogin(["user_id"]))).toEqual([]);
    expect(findNonSnakeCaseIdentityClaimKeys(null)).toEqual([]);
  });
});

describe("scope tokens — RFC 6749 §3.3", () => {
  it("accepts NQCHAR tokens and refuses a space, a quote, a backslash, a control or nothing", () => {
    for (const ok of ["read", "https://www.googleapis.com/auth/gmail.readonly", "repo:status!"]) {
      expect(scopeTokenSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of ["", "read write", 're"ad', "re\\ad", "read\n", "lecture é"]) {
      expect(scopeTokenSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("locates every scope of a manifest that is not one token", () => {
    const found = findInvalidScopeTokens({
      auths: {
        primary: {
          type: "oauth2",
          required_scopes: ["openid", "read write"],
          scope_catalog: [{ value: "read" }, { value: 'adm"in' }],
        },
        key: { type: "api_key" },
      },
      tools_policy: { send: { required_scopes: { primary: ["mail.send", "a b"] } } },
    });
    expect(found.map((v) => v.path.join("."))).toEqual([
      "auths.primary.required_scopes.1",
      "auths.primary.scope_catalog.1.value",
      "tools_policy.send.required_scopes.primary.1",
    ]);
    expect(findInvalidScopeTokens({ auths: { primary: { required_scopes: ["openid"] } } })).toEqual(
      [],
    );
  });
});

describe("findCleartextInjectedCredentials — no plain-http entry for an injected credential", () => {
  const HTTP = { http: { in: "header", name: "Authorization", value: "{$credential.token}" } };
  const paths = (auth: Record<string, unknown>, trusted?: (host: string) => boolean) =>
    findCleartextInjectedCredentials({ auths: { primary: auth } }, trusted).map((v) =>
      v.path.join("."),
    );

  it("refuses each http:// entry of an injecting auth, and only those", () => {
    const authorized_uris = [
      "https://api.example.com/**",
      "http://api.example.com/**",
      "HTTP://legacy.example.com/v1/*",
      "{$credential.site_url}/**",
      "http://{$credential.host}/**",
    ];
    expect(paths({ type: "custom", authorized_uris, delivery: HTTP })).toEqual([
      "auths.primary.authorized_uris.1",
      "auths.primary.authorized_uris.2",
      "auths.primary.authorized_uris.4",
    ]);
    expect(paths({ type: "api_key", authorized_uris: ["http://api.example.com/**"] })).toEqual([
      "auths.primary.authorized_uris.0",
    ]);
  });

  it("judges a credential injected in the query like one in a header", () => {
    const delivery = { http: { in: "query", name: "key", value: "{$credential.token}" } };
    const authorized_uris = ["https://api.example.com/**", "http://api.example.com/**"];
    expect(paths({ type: "custom", authorized_uris, delivery })).toEqual(
      paths({ type: "custom", authorized_uris, delivery: HTTP }),
    );
    expect(paths({ type: "custom", authorized_uris, delivery })).toEqual([
      "auths.primary.authorized_uris.1",
    ]);
  });

  it("accepts http:// for a host the operator designated, and for an auth that injects nothing", () => {
    const authorized_uris = ["http://vault.internal/**", "http://api.example.com/**"];
    expect(
      paths({ type: "custom", authorized_uris, delivery: HTTP }, (h) => h === "vault.internal"),
    ).toEqual(["auths.primary.authorized_uris.1"]);
    expect(paths({ type: "custom", authorized_uris })).toEqual([]);
  });
});

describe("findUnboundedInjectedCredentials — write-path allowlist bound", () => {
  const HTTP = { http: { in: "header", name: "Authorization", value: "{$credential.token}" } };
  const withAuth = (auth: Record<string, unknown>) => ({ auths: { primary: auth } });
  const paths = (auth: Record<string, unknown>) =>
    findUnboundedInjectedCredentials(withAuth(auth)).map((v) => v.path.join("."));

  it("accepts an injecting auth whose authorized_uris name the host", () => {
    for (const authorized_uris of [
      ["https://api.zoom.us/**"],
      ["https://*.salesforce.com/**", "https://*.example.com./v1/*"],
      ["{$credential.site_url}/**", "https://{$credential.subdomain}.zendesk.com/**"],
    ]) {
      expect(paths({ type: "custom", authorized_uris, delivery: HTTP })).toEqual([]);
    }
  });

  it("refuses allow_all_uris on an explicit delivery.http or an auth-type default header", () => {
    expect(paths({ type: "custom", allow_all_uris: true, delivery: HTTP })).toEqual([
      "auths.primary.allow_all_uris",
    ]);
    for (const type of ["oauth2", "api_key", "basic"]) {
      expect(paths({ type, allow_all_uris: true })).toEqual(["auths.primary.allow_all_uris"]);
    }
  });

  it("judges a credential injected in the query like one in a header", () => {
    const delivery = { http: { in: "query", name: "key", value: "{$credential.token}" } };
    const cases: [Record<string, unknown>, string[]][] = [
      [{ authorized_uris: ["https://api.example.com/**"] }, []],
      [{ allow_all_uris: true }, ["auths.primary.allow_all_uris"]],
      [{}, ["auths.primary.authorized_uris"]],
      [{ authorized_uris: ["https://**"] }, ["auths.primary.authorized_uris.0"]],
    ];
    for (const [bound, refused] of cases) {
      expect(paths({ type: "custom", ...bound, delivery })).toEqual(refused);
      expect(paths({ type: "custom", ...bound, delivery: HTTP })).toEqual(refused);
    }
  });

  it("refuses an injecting auth that declares no authorized_uris, like the run-time guard", () => {
    for (const authorized_uris of [undefined, []]) {
      expect(paths({ type: "api_key", authorized_uris })).toEqual([
        "auths.primary.authorized_uris",
      ]);
    }
  });

  it("refuses every authorized_uris entry that leaves the host to the caller", () => {
    const authorized_uris = [
      "https://api.example.com/**",
      "https://**",
      "*://**",
      "**",
      "https://*.com/**",
      "https://example.*/**",
      "https://*:443/**",
      "**://api.example.com/**",
      "https:///**",
      "https://*.com./**",
      "https://@x:y@**/**",
      "https://%2A%2A\\**",
    ];
    expect(paths({ type: "api_key", authorized_uris })).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => `auths.primary.authorized_uris.${i}`),
    );
  });

  it("refuses a wildcard right under a public suffix, keeps one under a registrable domain", () => {
    const authorized_uris = [
      "https://*.zendesk.com/**",
      "https://*.co.uk/**",
      "https://*.example.co.uk/**",
      "https://*.github.io/**",
      "https://*.someone.github.io/**",
      "https://{$credential.shop_domain}/**",
    ];
    expect(paths({ type: "api_key", authorized_uris })).toEqual([
      "auths.primary.authorized_uris.1",
      "auths.primary.authorized_uris.3",
    ]);
  });

  it("leaves an auth the proxy injects nothing for to the call-time guard", () => {
    for (const delivery of [undefined, { http: { name: "" } }]) {
      expect(
        paths({ type: "custom", allow_all_uris: true, authorized_uris: ["https://**"], delivery }),
      ).toEqual([]);
    }
  });

  it("is not a read-path rule, and finds nothing on a non-manifest", () => {
    const manifest = baseManifest();
    const auths = manifest.auths as Record<string, Record<string, unknown>>;
    for (const auth of Object.values(auths)) auth.allow_all_uris = true;
    expect(validateManifest(manifest).valid).toBe(true);
    expect(findUnboundedInjectedCredentials(manifest).length).toBeGreaterThan(0);
    expect(findUnboundedInjectedCredentials(null)).toEqual([]);
    expect(findUnboundedInjectedCredentials({ auths: { primary: null } })).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// mtls + delivery.http install gate (§7.6)
// ─────────────────────────────────────────────

describe("integrationManifestSchema — mtls + delivery.http install gate", () => {
  it("rejects mtls auth combined with delivery.http", () => {
    const m = baseManifest({
      source: { kind: "none" },
      auths: {
        client_cert: {
          type: "mtls",
          credentials: {
            schema: {
              type: "object",
              properties: {
                cert: { type: "string" },
                key: { type: "string" },
              },
              required: ["cert", "key"],
            },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery: {
            http: {
              in: "header",
              name: "X-Client-Cert",
              value: "{$credential.cert}",
            },
          },
        },
      },
    });
    const r = integrationManifestSchema.safeParse(m);
    expect(r.success).toBe(false);
    if (!r.success) {
      const onHttp = r.error.issues.find(
        (i) => i.path.join(".") === "auths.client_cert.delivery.http",
      );
      expect(onHttp).toBeDefined();
      expect(onHttp!.message).toMatch(/mtls \+ delivery\.http/);
    }
  });

  it("accepts mtls auth with delivery.files", () => {
    const m = baseManifest({
      source: { kind: "none" },
      auths: {
        client_cert: {
          type: "mtls",
          credentials: {
            schema: {
              type: "object",
              properties: {
                cert: { type: "string" },
                key: { type: "string" },
              },
              required: ["cert", "key"],
            },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery: {
            files: {
              "/etc/cert.pem": { value: "{$credential.cert}" },
              "/etc/key.pem": { value: "{$credential.key}" },
            },
          },
        },
      },
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// connect.login — outputs + §7.7 gating
// ─────────────────────────────────────────────

const unevaluablePaths = (manifest: unknown) =>
  findUnevaluableExpressions(manifest).map((v) => v.path.join("."));

function customWithConnect(connect: Record<string, unknown>, delivery?: Record<string, unknown>) {
  return baseManifest({
    source: { kind: "none" },
    auths: {
      session: {
        type: "custom",
        credentials: { schema: { type: "object", properties: { email: { type: "string" } } } },
        authorized_uris: ["https://api.example.com/**"],
        connect,
        delivery: delivery ?? { env: { TOKEN: { value: "{$credential.token}" } } },
      },
    },
  });
}

describe("integrationManifestSchema — connect.login", () => {
  it("accepts a custom auth with a declarative login + outputs", () => {
    const r = integrationManifestSchema.safeParse(
      customWithConnect({
        login: {
          request: { method: "POST", url: "https://api.example.com/login" },
          success_criteria: [{ condition: "$statusCode == 200" }],
          outputs: { token: "$response.body#/access_token" },
        },
      }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects connect on a non-custom auth", () => {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.connect = {
      login: { request: { method: "POST", url: "https://x" }, outputs: { t: "$response.body#/t" } },
    };
    expect(integrationManifestSchema.safeParse(m).success).toBe(false);
  });

  it("rejects connect declaring both login and tool", () => {
    const r = integrationManifestSchema.safeParse(
      customWithConnect({
        login: {
          request: { method: "POST", url: "https://x" },
          outputs: { t: "$response.body#/t" },
        },
        tool: {},
      }),
    );
    expect(r.success).toBe(false);
  });

  it("rejects a login with no outputs", () => {
    expect(
      errorPaths(
        customWithConnect({
          login: { request: { method: "POST", url: "https://api.example.com/login" } },
        }),
      ),
    ).toContain("auths.session.connect.login.outputs");
  });

  it("rejects expires_in_output that is not a declared output", () => {
    expect(
      errorPaths(
        customWithConnect({
          login: {
            request: { method: "POST", url: "https://x" },
            outputs: { token: "$response.body#/token" },
            expires_in_output: "exp",
          },
        }),
      ),
    ).toContain("auths.session.connect.login.expires_in_output");
  });

  it("refuses a jsonpath output selector outside the subset on write, not in the schema", () => {
    const manifest = customWithConnect({
      login: {
        request: { method: "POST", url: "https://x" },
        outputs: {
          token: { context: "$response.body", selector: "$..token", type: "jsonpath" },
        },
      },
    });
    expect(errorPaths(manifest)).toEqual([]);
    expect(unevaluablePaths(manifest)).toEqual([
      "auths.session.connect.login.outputs.token.selector",
    ]);
  });

  it("refuses a jsonpath success criterion outside the subset, and leaves other types alone", () => {
    const paths = unevaluablePaths(
      customWithConnect({
        login: {
          request: { method: "POST", url: "https://x" },
          success_criteria: [
            { condition: "$statusCode == 200" },
            { condition: "$[?(@.ok)]", type: "jsonpath" },
            { condition: "[a-z]+", type: "regex" },
          ],
          outputs: {
            token: { context: "$response.body", selector: "$.session['id']", type: "jsonpath" },
            raw: { context: "$response.body", selector: "/token", type: "jsonpointer" },
          },
        },
      }),
    );
    expect(paths).toEqual(["auths.session.connect.login.success_criteria.1"]);
  });

  it("rejects identity_outputs that are not declared outputs", () => {
    expect(
      errorPaths(
        customWithConnect({
          login: {
            request: { method: "POST", url: "https://x" },
            outputs: { token: "$response.body#/token" },
            identity_outputs: ["sub"],
          },
        }),
      ),
    ).toContain("auths.session.connect.login.identity_outputs");
  });

  it("§7.7 gating: rejects delivery referencing a non-output credential field", () => {
    expect(
      errorPaths(
        customWithConnect(
          {
            login: {
              request: { method: "POST", url: "https://x" },
              outputs: { token: "$response.body#/token" },
            },
          },
          { env: { TOKEN: { value: "{$credential.secret_login_password}" } } },
        ),
      ),
    ).toContain("auths.session.delivery");
  });

  it("§7.7 gating: accepts delivery referencing a declared output", () => {
    const r = integrationManifestSchema.safeParse(
      customWithConnect(
        {
          login: {
            request: { method: "POST", url: "https://x" },
            outputs: { token: "$response.body#/token" },
          },
        },
        { env: { TOKEN: { value: "{$credential.token}" } } },
      ),
    );
    expect(r.success).toBe(true);
  });

  it("accepts an orchestrated connect.tool", () => {
    const r = integrationManifestSchema.safeParse(
      customWithConnect({ tool: {} }, { env: { TOKEN: { value: "{$credential.token}" } } }),
    );
    expect(r.success).toBe(true);
  });
});

describe("findUnevaluableExpressions — write-path expression rule (§7.6/§7.7)", () => {
  const login = (overrides: Record<string, unknown> = {}) => ({
    login: {
      request: {
        method: "POST",
        url: "https://api.example.com/login",
        content_type: "application/x-www-form-urlencoded",
        body: "p={{password}}",
      },
      outputs: { token: "$response.body#/token" },
      ...overrides,
    },
  });
  const tokenHttp = (value: string) => ({ http: { in: "header", name: "Authorization", value } });
  const paths = (manifest: unknown) =>
    findUnevaluableExpressions(manifest).map((v) => v.path.join("."));

  it("accepts every form the engine evaluates", () => {
    expect(
      paths(
        customWithConnect(
          login({
            success_criteria: [
              { condition: "$response.header.X-Ok == 'yes'" },
              { condition: "ok", type: "regex", context: "$response.header.X-State" },
            ],
            outputs: {
              token: "$response.body#/token",
              raw: "$response.body",
              csrf: { from: "regex", source: "$response.header.Set-Cookie", pattern: "c=(\\w+)" },
              sub: { from: "jwt", token: "{$credential.token}", path: "/sub" },
            },
          }),
          tokenHttp("Bearer {$credential.token}"),
        ),
      ),
    ).toEqual([]);
  });

  it("is not a read-path rule, and finds nothing on a non-manifest", () => {
    const m = customWithConnect(login(), tokenHttp("Bearer {$outputs.token}"));
    expect(errorPaths(m)).toEqual([]);
    expect(findUnevaluableExpressions(m).map((v) => [v.authKey, v.path.join(".")])).toEqual([
      ["session", "auths.session.delivery.http.value"],
    ]);
    expect(findUnevaluableExpressions(null)).toEqual([]);
    expect(
      findUnevaluableExpressions({ auths: { a: null, b: { connect: { login: {} } } } }),
    ).toEqual([]);
  });

  it("rejects a non-credential expression in env, files and authorized_uris", () => {
    const m = customWithConnect(login(), {
      env: { A: { value: "{$credential.token}{$inputs.x}" } },
      files: { "/f": { value: "{$credential.a-b}" } },
    });
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.session!.authorized_uris = ["https://{$outputs.host}/**"];
    expect(paths(m)).toEqual([
      "auths.session.delivery.env.A",
      "auths.session.delivery.files./f",
      "auths.session.authorized_uris.0",
    ]);
  });

  it("rejects a {$…} expression in the login request", () => {
    const m = customWithConnect(
      login({
        request: {
          method: "POST",
          url: "https://api.example.com/login",
          body: "p={$credential.password}",
        },
      }),
    );
    expect(paths(m)).toEqual(["auths.session.connect.login.request.body"]);
  });

  it("rejects output expressions the engine cannot evaluate", () => {
    const found = paths(
      customWithConnect(
        login({
          outputs: {
            token: "$response.body#/token",
            alias: "$outputs.token",
            sel: { context: "$response.header.X", selector: "$.a", type: "jsonpath" },
            bare: { from: "jwt", token: "token", path: "/sub" },
            ext: { from: "jwt", token: "{$outputs.token}", path: "/sub" },
            missing: { from: "jwt", token: "{$credential.nope}", path: "/sub" },
            chained: { from: "jwt", token: "{$credential.bare}", path: "/sub" },
            braced: { from: "regex", source: "{$response.body}", pattern: "(.+)" },
          },
        }),
      ),
    );
    expect(found).toEqual(
      expect.arrayContaining([
        "auths.session.connect.login.outputs.alias",
        "auths.session.connect.login.outputs.sel.context",
        "auths.session.connect.login.outputs.bare.token",
        "auths.session.connect.login.outputs.ext.token",
        "auths.session.connect.login.outputs.missing.token",
        "auths.session.connect.login.outputs.chained.token",
        "auths.session.connect.login.outputs.braced.source",
      ]),
    );
  });

  it("rejects criteria whose context or operand the engine cannot evaluate", () => {
    const found = paths(
      customWithConnect(
        login({
          success_criteria: [
            { condition: "$status == 200" },
            { condition: "$.ok", type: "jsonpath", context: "$response.header.X" },
            { condition: "ok", type: "regex", context: "$response.body#/a" },
          ],
        }),
      ),
    );
    expect(found).toEqual([
      "auths.session.connect.login.success_criteria.0",
      "auths.session.connect.login.success_criteria.1",
      "auths.session.connect.login.success_criteria.2",
    ]);
  });
});

// ─────────────────────────────────────────────
// scope_catalog cross-field rules
// ─────────────────────────────────────────────

describe("integrationManifestSchema — scope_catalog", () => {
  function withCatalog(extra: Record<string, unknown>): Record<string, unknown> {
    const m = baseManifest();
    const auths = m.auths as Record<string, Record<string, unknown>>;
    Object.assign(auths.oauth!, extra);
    return m;
  }

  it("accepts a scope_catalog and required_scopes subset", () => {
    const m = withCatalog({
      scope_catalog: [
        { value: "read", label: "Read" },
        { value: "write", label: "Write" },
      ],
      required_scopes: ["read"],
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("rejects required_scopes outside the catalog", () => {
    const m = withCatalog({
      scope_catalog: [{ value: "read", label: "Read" }],
      required_scopes: ["write"],
    });
    expect(errorPaths(m)).toContain("auths.oauth.required_scopes");
  });

  it("accepts implies referencing another catalog value", () => {
    const m = withCatalog({
      scope_catalog: [
        { value: "admin", label: "Admin", implies: ["read"] },
        { value: "read", label: "Read" },
      ],
    });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("rejects implies referencing a value not in the catalog", () => {
    const m = withCatalog({
      scope_catalog: [{ value: "admin", label: "Admin", implies: ["read"] }],
    });
    expect(errorPaths(m)).toContain("auths.oauth.scope_catalog");
  });

  it("rejects self-imply", () => {
    const m = withCatalog({
      scope_catalog: [{ value: "read", label: "Read", implies: ["read"] }],
    });
    expect(errorPaths(m)).toContain("auths.oauth.scope_catalog");
  });

  it("skips catalog validation when scope_catalog is omitted", () => {
    const m = withCatalog({ required_scopes: ["anything"] });
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// tools_policy.{name} metadata cross-field
// ─────────────────────────────────────────────

function multiAuthManifest(toolsPolicy: Record<string, unknown>): Record<string, unknown> {
  return baseManifest({
    source: { kind: "remote", remote: { url: "https://x/mcp", transport: "sse" } },
    auths: {
      oauth: {
        type: "oauth2",
        issuer: "https://idp",
        authorized_uris: ["https://api/**"],
        delivery: {
          http: { in: "header", name: "Authorization", value: "{$credential.access_token}" },
        },
        scope_catalog: [
          { value: "repo", label: "Repo" },
          { value: "read:org", label: "Read org" },
        ],
      },
      pat: {
        type: "api_key",
        credentials: { schema: { type: "object", properties: { token: { type: "string" } } } },
        authorized_uris: ["https://api/**"],
        delivery: { env: { TOKEN: { value: "{$credential.token}" } } },
      },
    },
    tools_policy: toolsPolicy,
  });
}

describe("integrationManifestSchema — tools_policy metadata", () => {
  it("accepts a tool with per-auth required_scopes (single auth)", () => {
    const m = baseManifest({
      tools_policy: {
        list_messages: {
          required_scopes: { oauth: ["read"] },
        },
      },
    });
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.scope_catalog = [{ value: "read", label: "Read" }];
    expect(integrationManifestSchema.safeParse(m).success).toBe(true);
  });

  it("rejects required_scopes not in the targeted auth catalog", () => {
    expect(
      errorPaths(
        multiAuthManifest({
          list_issues: { required_scopes: { oauth: ["bogus"] } },
        }),
      ),
    ).toContain("tools_policy.list_issues.required_scopes.oauth");
  });

  it("rejects a required_scopes key that matches no auth", () => {
    expect(
      errorPaths(
        multiAuthManifest({
          list_issues: { required_scopes: { nope: ["repo"] } },
        }),
      ),
    ).toContain("tools_policy.list_issues.required_scopes.nope");
  });

  it("accepts a well-formed multi-auth tool", () => {
    const r = integrationManifestSchema.safeParse(
      multiAuthManifest({ list_issues: { required_scopes: { oauth: ["repo"] } } }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts scopes declared under multiple auths", () => {
    // pat has no scope_catalog, so only declare an empty set there; oauth scoped.
    const r = integrationManifestSchema.safeParse(
      multiAuthManifest({ list_issues: { required_scopes: { oauth: ["repo"], pat: [] } } }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts a tool without required_scopes (default behaviour)", () => {
    const r = integrationManifestSchema.safeParse(
      baseManifest({
        tools_policy: { list_messages: {} },
      }),
    );
    expect(r.success).toBe(true);
  });
});

// ─────────────────────────────────────────────
// validateManifest dispatch
// ─────────────────────────────────────────────

describe("validateManifest — integration dispatch", () => {
  it("routes a valid integration manifest through the integration schema", () => {
    const r = validateManifest(baseManifest());
    expect(r.valid).toBe(true);
  });

  it("surfaces integration-specific errors on failure", () => {
    const m = baseManifest();
    delete m.source;
    const r = validateManifest(m);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("source"))).toBe(true);
  });
});

// ─────────────────────────────────────────────
// upload protocol reserved-values re-export
// ─────────────────────────────────────────────

describe("RESERVED_INTEGRATION_UPLOAD_PROTOCOLS", () => {
  it("matches the AFPS reserved set", () => {
    expect([...RESERVED_INTEGRATION_UPLOAD_PROTOCOLS].sort()).toEqual([
      "google-resumable",
      "ms-resumable",
      "s3-multipart",
      "tus",
    ]);
  });
});

// ─────────────────────────────────────────────
// Helpers — getApiCallConfigs / getDeclaredToolNames / getAvailableScopes
// ─────────────────────────────────────────────

describe("getApiCallConfigs", () => {
  function apiCallManifest(metaAuths: Record<string, unknown>): IntegrationManifest {
    return parse(
      baseManifest({
        source: { kind: "none" },
        auths: {
          key: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api/**"],
            delivery: { env: { K: { value: "{$credential.k}" } } },
          },
          alt: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api/**"],
            delivery: { env: { K2: { value: "{$credential.k}" } } },
          },
        },
        _meta: { "dev.appstrate/api": { auths: metaAuths } },
      }),
    );
  }

  it("returns a single api_call config with upload protocols + its api_upload companion", () => {
    const m = apiCallManifest({ key: { upload_protocols: ["tus"] } });
    expect(getApiCallConfigs(m)).toEqual([
      {
        authKey: "key",
        toolName: "api_call",
        uploadProtocols: ["tus"],
        uploadToolName: "api_upload",
      },
    ]);
  });

  it("omits uploadToolName when the auth declares no upload_protocols", () => {
    const m = apiCallManifest({ key: {} });
    expect(getApiCallConfigs(m)[0]).not.toHaveProperty("uploadToolName");
  });

  it("drops malformed upload_protocols entries (non-string / empty) rather than trusting them", () => {
    // The install-time superRefine already rejects these, so bypass `parse` —
    // this is the defence-in-depth path for manifests already stored in the DB.
    const m = {
      ...baseManifest({ source: { kind: "none" } }),
      _meta: {
        "dev.appstrate/api": {
          auths: { oauth: { upload_protocols: ["tus", "", 42, "s3-multipart"] } },
        },
      },
    } as unknown as IntegrationManifest;
    expect(getApiCallConfigs(m)).toEqual([
      {
        authKey: "oauth",
        toolName: "api_call",
        uploadProtocols: ["tus", "s3-multipart"],
        uploadToolName: "api_upload",
      },
    ]);
  });

  it("omits uploadToolName when every declared upload_protocol is malformed", () => {
    const m = {
      ...baseManifest({ source: { kind: "none" } }),
      _meta: { "dev.appstrate/api": { auths: { oauth: { upload_protocols: ["", 7] } } } },
    } as unknown as IntegrationManifest;
    expect(getApiCallConfigs(m)).toEqual([
      { authKey: "oauth", toolName: "api_call", uploadProtocols: [] },
    ]);
  });

  it("names per-auth tools when several auths opt in", () => {
    const m = apiCallManifest({ key: {}, alt: {} });
    expect(getApiCallConfigs(m)).toEqual([
      { authKey: "key", toolName: "api_call__key", uploadProtocols: [] },
      { authKey: "alt", toolName: "api_call__alt", uploadProtocols: [] },
    ]);
  });

  it("names the api_upload companion per-auth when several auths opt in", () => {
    const m = apiCallManifest({
      key: { upload_protocols: ["google-resumable"] },
      alt: { upload_protocols: ["tus"] },
    });
    expect(getApiCallConfigs(m).map((c) => c.uploadToolName)).toEqual([
      "api_upload__key",
      "api_upload__alt",
    ]);
  });

  it("keeps valid long auth keys while deriving bounded stable multi-auth names", () => {
    const longAuthKey = "authentication_key_that_is_valid_but_long";
    // The bounded canonical name. The raw `api_call__{longAuthKey}` spelling
    // used to be accepted alongside it; that alias is gone, so the canonical
    // token is the only name a manifest may use.
    const canonicalCall = "api_call__h0a0593260c3968fd8";
    const auth = (envName: string) => ({
      type: "api_key",
      credentials: { schema: { type: "object", properties: {} } },
      authorized_uris: ["https://api/**"],
      delivery: { env: { [envName]: { value: "{$credential.k}" } } },
    });
    const manifest = parse(
      baseManifest({
        source: { kind: "none" },
        default_tools: [canonicalCall],
        auths: { short: auth("SHORT"), [longAuthKey]: auth("LONG") },
        _meta: {
          "dev.appstrate/api": {
            auths: {
              short: {},
              [longAuthKey]: { upload_protocols: ["google-resumable"] },
            },
          },
        },
      }),
    );

    const config = getApiCallConfigs(manifest).find((entry) => entry.authKey === longAuthKey)!;
    expect(config.authKey).toBe(longAuthKey);
    expect(config.toolName).toBe(canonicalCall);
    expect(config.uploadToolName).toBe(config.toolName.replace(/^api_call/, "api_upload"));
    expect(`${"n".repeat(24)}__${config.uploadToolName}`).toHaveLength(MCP_TOOL_NAME_MAX_LENGTH);
    expect(readDefaultTools(manifest)).toEqual([canonicalCall]);

    const hiddenCanonical = {
      ...manifest,
      hidden_tools: [canonicalCall],
    } as IntegrationManifest;
    expect(resolveIntegrationToolCatalog({ integration: hiddenCanonical })).toEqual([
      { name: "api_call__short" },
    ]);
  });

  it("refuses a manifest naming the pre-bounding raw auth-key spelling", () => {
    // `api_call__{longAuthKey}` is not a tool this integration exposes any
    // more. It must fail validation rather than be silently canonicalized —
    // an accepted-but-rewritten name is how two spellings for one capability
    // came to exist in the first place.
    const longAuthKey = "authentication_key_that_is_valid_but_long";
    const auth = (envName: string) => ({
      type: "api_key",
      credentials: { schema: { type: "object", properties: {} } },
      authorized_uris: ["https://api/**"],
      delivery: { env: { [envName]: { value: "{$credential.k}" } } },
    });
    expect(() =>
      parse(
        baseManifest({
          source: { kind: "none" },
          default_tools: [`api_call__${longAuthKey}`],
          auths: { short: auth("SHORT"), [longAuthKey]: auth("LONG") },
          _meta: {
            "dev.appstrate/api": {
              auths: { short: {}, [longAuthKey]: { upload_protocols: ["google-resumable"] } },
            },
          },
        }),
      ),
    ).toThrow(/not a tool this integration exposes/);
  });

  it("returns [] when the integration declares no api_call extension", () => {
    expect(getApiCallConfigs(parse(baseManifest()))).toEqual([]);
  });

  it("works orthogonally to a local source (api_call alongside an MCP server)", () => {
    const m = parse(
      baseManifest({
        source: LOCAL_SOURCE,
        _meta: { "dev.appstrate/api": { auths: { oauth: {} } } },
      }),
    );
    expect(getApiCallConfigs(m)).toEqual([
      { authKey: "oauth", toolName: "api_call", uploadProtocols: [] },
    ]);
  });
});

describe("getDeclaredToolNames / getAvailableScopes", () => {
  function withTools(): IntegrationManifest {
    const m = baseManifest({
      tools_policy: {
        list_messages: { required_scopes: { oauth: ["read"] } },
        send_message: { required_scopes: { oauth: ["write"] } },
      },
    });
    const auths = m.auths as Record<string, Record<string, unknown>>;
    auths.oauth!.scope_catalog = [
      { value: "read", label: "Read" },
      { value: "write", label: "Write" },
    ];
    return parse(m);
  }

  it("getDeclaredToolNames returns the tool record keys", () => {
    expect(getDeclaredToolNames(withTools()).sort()).toEqual(["list_messages", "send_message"]);
  });

  it("getDeclaredToolNames returns [] when no tools block", () => {
    expect(getDeclaredToolNames(parse(baseManifest()))).toEqual([]);
  });

  it("getAvailableScopes returns the union of catalog values", () => {
    expect([...getAvailableScopes(withTools())].sort()).toEqual(["read", "write"]);
  });

  it("getAvailableScopes returns [] with no catalog", () => {
    expect(getAvailableScopes(parse(baseManifest()))).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// getConnectToolNames — spec-natural ONLY (R8b N-2)
//
// No vendor-`_meta` fallback exists: `getConnectToolNames` reads
// `connect.tool.name` and nothing else. The header claimed one for as long as
// this section has existed, which is the same false back-compat the guide
// correction deleted from `writing-an-integration-with-connect.md`.
// ─────────────────────────────────────────────

/** Build a custom-auth integration carrying a `connect.tool` block under the
 *  caller-specified shape. */
function connectToolManifest(connectBlock: Record<string, unknown>): IntegrationManifest {
  return parse(
    baseManifest({
      source: { kind: "none" },
      auths: {
        session: {
          type: "custom",
          credentials: {
            schema: { type: "object", properties: { token: { type: "string" } } },
          },
          authorized_uris: ["https://api.example.com/**"],
          connect: connectBlock,
          delivery: { env: { TOKEN: { value: "{$credential.token}" } } },
        },
      },
    }),
  );
}

describe("getConnectToolNames — AFPS spec-natural", () => {
  it("reads the spec-natural `connect.tool.name` location (R8b N-2)", () => {
    // AFPS §7.7: `connect.tool` is the canonical block for the
    // orchestrated-acquisition mode; the inner `name` is the tool reference.
    const m = connectToolManifest({ tool: { name: "perform_login" } });
    expect(getConnectToolNames(m)).toEqual(["perform_login"]);
  });

  it("reads the platform's `_meta` location, which wins over `connect.tool.name`", () => {
    const _meta = { "dev.appstrate/connect": { tool: "login", run_at: "run-start" } };
    for (const tool of [{}, { name: "perform_login" }]) {
      const m = connectToolManifest({ tool, _meta });
      expect(getConnectToolNames(m)).toEqual(["login"]);
      expect(hiddenToolNames(m).has("login")).toBe(true);
    }
  });

  it("names no login tool without `connect.tool`", () => {
    expect(
      connectToolName({ connect: { _meta: { "dev.appstrate/connect": { tool: "login" } } } }),
    ).toBeUndefined();
    expect(connectToolName({ connect: { tool: {} } })).toBeUndefined();
  });

  it("returns [] when no auth declares connect.tool", () => {
    expect(getConnectToolNames(parse(baseManifest()))).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// scope expansion + missing scopes
// ─────────────────────────────────────────────

function scopedManifest(): IntegrationManifest {
  const m = baseManifest({
    tools_policy: {
      read_tool: { required_scopes: { oauth: ["read:org"] } },
      admin_tool: { required_scopes: { oauth: ["admin:org"] } },
    },
  });
  const auths = m.auths as Record<string, Record<string, unknown>>;
  auths.oauth!.scope_catalog = [
    { value: "admin:org", label: "Admin", implies: ["write:org"] },
    { value: "write:org", label: "Write", implies: ["read:org"] },
    { value: "read:org", label: "Read" },
  ];
  return parse(m);
}

describe("findInvalidConnectMeta", () => {
  const withMeta = (meta: unknown) => ({
    auths: { session: { connect: { tool: {}, _meta: { "dev.appstrate/connect": meta } } } },
  });
  const path = ["auths", "session", "connect", "_meta", "dev.appstrate/connect"];

  it("accepts the keys of the schema, and a manifest without the block", () => {
    const every = {
      tool: "login",
      run_at: "run-start",
      reauth_on: [401],
      produces: ["token"],
      persist_login_secret: true,
    };
    expect(findInvalidConnectMeta(withMeta(every))).toEqual([]);
    expect(findInvalidConnectMeta(baseManifest())).toEqual([]);
    expect(findInvalidConnectMeta({ auths: { session: { connect: { tool: {} } } } })).toEqual([]);
    expect(findInvalidConnectMeta(null)).toEqual([]);
  });

  it("refuses an unknown key, naming the keys that exist", () => {
    const [issue, ...rest] = findInvalidConnectMeta(withMeta({ tool: "login", outputs: ["t"] }));
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ authKey: "session", path });
    expect(issue!.message).toContain('"outputs"');
    expect(issue!.message).toContain("produces");
  });

  it("refuses a known key of the wrong type", () => {
    expect(
      findInvalidConnectMeta(withMeta({ tool: "login", produces: "token" })).map((i) => i.path),
    ).toEqual([[...path, "produces"]]);
  });
});

describe("findUnsupportedRemoteTransport", () => {
  const remote = (transport: string) => ({
    source: { kind: "remote", remote: { url: "https://mcp.example.test/mcp", transport } },
  });

  it("refuses the SSE transport on its field, and nothing else", () => {
    expect(findUnsupportedRemoteTransport(remote("sse")).map((i) => i.path)).toEqual([
      ["source", "remote", "transport"],
    ]);
    expect(findUnsupportedRemoteTransport(remote("streamable-http"))).toEqual([]);
    expect(findUnsupportedRemoteTransport({ source: { kind: "none" } })).toEqual([]);
    expect(findUnsupportedRemoteTransport(null)).toEqual([]);
  });
});

describe("expandScopesGranted", () => {
  it("expands transitively (admin:org → write:org → read:org)", () => {
    expect(expandScopesGranted(["admin:org"], scopedManifest(), "oauth").sort()).toEqual(
      ["admin:org", "read:org", "write:org"].sort(),
    );
  });

  it("returns granted deduplicated when no catalog", () => {
    expect(expandScopesGranted(["a", "a", "b"], parse(baseManifest()), "oauth").sort()).toEqual([
      "a",
      "b",
    ]);
  });

  it("returns granted unchanged for an unknown auth key", () => {
    expect(expandScopesGranted(["x"], scopedManifest(), "nope")).toEqual(["x"]);
  });
});

describe("scopesNotCovered", () => {
  it("never counts offline_access as uncovered: the server decides on refresh tokens", () => {
    const manifest = { auths: { oauth: { type: "oauth2" } } } as unknown as IntegrationManifest;
    expect(scopesNotCovered(["read", "offline_access"], ["read"], manifest, "oauth")).toEqual([]);
  });

  const USERINFO_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
  const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
  const m = baseManifest();
  const auths = m.auths as Record<string, Record<string, unknown>>;
  auths.oauth!.scope_catalog = [
    { value: USERINFO_EMAIL, label: "Email", implies: ["email"] },
    { value: "email", label: "Email (short)" },
    { value: GMAIL_READONLY, label: "Read mail" },
  ];
  auths.plain = {
    ...auths.oauth!,
    scope_catalog: [
      { value: USERINFO_EMAIL, label: "Email" },
      { value: "email", label: "Email (short)" },
    ],
  };
  const google = parse(m);

  it("counts a scope as covered by the alias the catalog declares", () => {
    // Google echoes `userinfo.email` for a requested `email` (issue #1131).
    expect(
      scopesNotCovered(["openid", "email"], ["openid", USERINFO_EMAIL], google, "oauth"),
    ).toEqual([]);
  });

  it("reports a required scope the grant genuinely lacks", () => {
    expect(scopesNotCovered(["email", GMAIL_READONLY], [USERINFO_EMAIL], google, "oauth")).toEqual([
      GMAIL_READONLY,
    ]);
  });

  it("compares verbatim for an auth key without the alias", () => {
    // The alias is per auth: `plain` lists the same scopes without `implies`.
    expect(scopesNotCovered(["email"], [USERINFO_EMAIL], google, "oauth")).toEqual([]);
    expect(scopesNotCovered(["email"], [USERINFO_EMAIL], google, "plain")).toEqual(["email"]);
  });
});

describe("scopesUnrequested", () => {
  const manifest = {
    auths: {
      oauth: {
        type: "oauth2",
        scope_catalog: [
          { value: "repo", label: "Repositories", implies: ["public_repo"] },
          { value: "Files.Read", label: "Read files" },
        ],
      },
    },
  } as unknown as IntegrationManifest;

  it("names what was granted beyond the request, in the catalog or not", () => {
    // Microsoft returns what was consented for another integration of the same app.
    expect(
      scopesUnrequested(["Files.Read"], ["Files.Read", "Mail.ReadWrite"], manifest, "oauth"),
    ).toEqual(["Mail.ReadWrite"]);
  });

  it("counts a scope the requested one implies as requested, not its parent", () => {
    expect(scopesUnrequested(["repo"], ["repo", "public_repo"], manifest, "oauth")).toEqual([]);
    expect(scopesUnrequested(["public_repo"], ["repo"], manifest, "oauth")).toEqual(["repo"]);
  });

  it("never names an identity scope", () => {
    const identity = [
      "openid",
      "profile",
      "email",
      "address",
      "phone",
      "offline_access",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ];
    expect(identity.every(isIdentityScope)).toBe(true);
    expect(isIdentityScope("User.Read")).toBe(false);
    expect(scopesUnrequested([], identity, manifest, "oauth")).toEqual([]);
  });
});

describe("scopesContributedByTools / requiredScopesForAgent", () => {
  const m = scopedManifest();

  it("unions required_scopes across the selected tools", () => {
    expect(
      scopesContributedByTools({
        manifest: m,
        authKey: "oauth",
        agentTools: ["read_tool", "admin_tool"],
        blockedTools: [],
      }).sort(),
    ).toEqual(["admin:org", "read:org"].sort());
  });

  it("returns [] with no tools selected", () => {
    expect(
      scopesContributedByTools({ manifest: m, authKey: "oauth", agentTools: [], blockedTools: [] }),
    ).toEqual([]);
  });

  it("reads no selection as the integration's default_tools", () => {
    const inherited = { ...m, default_tools: ["admin_tool"] } as IntegrationManifest;
    expect(
      scopesContributedByTools({
        manifest: inherited,
        authKey: "oauth",
        agentTools: undefined,
        blockedTools: [],
      }),
    ).toEqual(["admin:org"]);
    expect(
      scopesContributedByTools({
        manifest: m,
        authKey: "oauth",
        agentTools: undefined,
        blockedTools: [],
      }),
    ).toEqual([]);
  });

  it("requiredScopesForAgent unions tool-inferred + explicit scopes", () => {
    expect(
      requiredScopesForAgent({
        manifest: m,
        authKey: "oauth",
        agentTools: ["read_tool"],
        agentScopes: ["write:org"],
        blockedTools: [],
      }).sort(),
    ).toEqual(["read:org", "write:org"].sort());
  });

  it('leaves a hidden tool out of the "*" wildcard', () => {
    const hidden = { ...m, hidden_tools: ["admin_tool"] } as IntegrationManifest;
    const scopes = scopesContributedByTools({
      manifest: hidden,
      authKey: "oauth",
      agentTools: "*",
      blockedTools: [],
    });
    expect(scopes).toContain("read:org");
    expect(scopes).not.toContain("admin:org");
  });

  it('counts every tools_policy entry under the "*" wildcard', () => {
    expect(
      requiredScopesForAgent({
        manifest: m,
        authKey: "oauth",
        agentTools: "*",
        agentScopes: undefined,
        blockedTools: [],
      }).sort(),
    ).toEqual(["admin:org", "read:org"]);
    expect(
      requiredScopesForAgent({
        manifest: m,
        authKey: "oauth",
        agentTools: "*",
        agentScopes: ["write:org"],
        blockedTools: [],
      }).sort(),
    ).toEqual(["admin:org", "read:org", "write:org"]);
  });

  it("reads the scopes an api_call declares in tools_policy, upload companion included", () => {
    const api = parse(
      baseManifest({
        source: { kind: "none" },
        tools_policy: { api_call: { required_scopes: { oauth: ["read:org"] } } },
        _meta: { "dev.appstrate/api": { auths: { oauth: { upload_protocols: ["tus"] } } } },
      }),
    );
    for (const agentTools of [["api_call"], ["api_upload"], "*"] as const) {
      expect(
        scopesContributedByTools({ manifest: api, authKey: "oauth", agentTools, blockedTools: [] }),
      ).toEqual(["read:org"]);
    }
    expect(
      scopesContributedByTools({
        manifest: api,
        authKey: "oauth",
        agentTools: [],
        blockedTools: [],
      }),
    ).toEqual([]);
  });
});

describe("a blocked tool contributes no scope", () => {
  const m = parse(
    baseManifest({
      tools_policy: {
        read_tool: { required_scopes: { oauth: ["read:org"] } },
        list_tool: { required_scopes: { oauth: ["read:org"] } },
        admin_tool: { required_scopes: { oauth: ["admin:org"] } },
      },
      default_tools: ["read_tool", "admin_tool"],
    }),
  );
  const needs = (
    agentTools: readonly string[] | "*" | undefined,
    blockedTools: string[],
    agentScopes?: string[],
  ) =>
    requiredScopesForAgent({
      manifest: m,
      authKey: "oauth",
      agentTools,
      agentScopes,
      blockedTools,
    });

  it("whether the tool is written, inherited or under the wildcard", () => {
    expect(needs(["read_tool", "admin_tool"], ["admin_tool"])).toEqual(["read:org"]);
    expect(needs(undefined, ["admin_tool"])).toEqual(["read:org"]);
    expect(needs("*", ["admin_tool"])).toEqual(["read:org"]);
    expect(defaultConnectionScopes(m, "oauth", ["admin_tool"])).toEqual(["read:org"]);
  });

  it("keeps a scope an allowed tool needs too, and one the agent names", () => {
    expect(needs(["read_tool", "list_tool"], ["read_tool"])).toEqual(["read:org"]);
    expect(needs(["read_tool", "list_tool"], ["read_tool", "list_tool"])).toEqual([]);
    expect(needs(["admin_tool"], ["admin_tool"], ["admin:org"])).toEqual(["admin:org"]);
  });

  it("leaves a grant without its scope covering the agent, until it is unblocked", () => {
    const missing = (blockedTools: string[]) =>
      missingScopesForConnection({
        manifest: m,
        authKey: "oauth",
        granted: ["read:org"],
        agentTools: undefined,
        agentScopes: undefined,
        blockedTools,
      });
    expect(missing(["admin_tool"])).toEqual([]);
    expect(missing([])).toEqual(["admin:org"]);
  });

  it("counts an api_call only when the run is served it", () => {
    const api = parse(
      baseManifest({
        tools_policy: {
          api_call: { required_scopes: { oauth: ["read:org"] } },
          api_upload: { required_scopes: { oauth: ["write:org"] } },
          send_mail: { required_scopes: { oauth: ["admin:org"] } },
        },
        _meta: { "dev.appstrate/api": { auths: { oauth: { upload_protocols: ["tus"] } } } },
      }),
    );
    const scopes = (agentTools: string[], blockedTools: string[], manifest = api) =>
      scopesContributedByTools({ manifest, authKey: "oauth", agentTools, blockedTools });
    const both = ["api_call", "api_upload"];
    expect(scopes(both, ["api_call"])).toEqual([]);
    expect(scopes(both, ["api_upload"])).toEqual(["read:org"]);
    expect(scopes(["api_upload"], ["api_call"])).toEqual([]);
    expect(scopes(["api_upload"], ["api_upload"])).toEqual([]);
    expect(scopes(["api_upload", "send_mail"], ["api_upload"])).toEqual(["admin:org"]);
    expect(scopes(["api_upload", "send_mail"], ["api_upload", "send_mail"])).toEqual([]);
    expect(scopes(["api_upload", "send_mail"], ["send_mail"]).sort()).toEqual([
      "read:org",
      "write:org",
    ]);
    const hidden = { ...api, hidden_tools: ["api_call"] } as IntegrationManifest;
    expect(scopes(["api_upload", "send_mail"], [], hidden)).toEqual(["admin:org"]);
  });
});

describe("authRequiredScopes / defaultConnectionScopes", () => {
  const withRequired = (extra: Record<string, unknown> = {}) => {
    const raw = baseManifest({
      tools_policy: {
        read_tool: { required_scopes: { oauth: ["read:org"] } },
        admin_tool: { required_scopes: { oauth: ["admin:org"] } },
      },
      ...extra,
    });
    (raw.auths as Record<string, Record<string, unknown>>).oauth!.required_scopes = ["openid"];
    return parse(raw);
  };

  it("reads the auth's required_scopes, none when undeclared or unknown", () => {
    expect(authRequiredScopes(withRequired(), "oauth")).toEqual(["openid"]);
    expect(authRequiredScopes(scopedManifest(), "oauth")).toEqual([]);
    expect(authRequiredScopes(withRequired(), "nope")).toEqual([]);
  });

  it("a default connection adds the scopes of default_tools to the required ones", () => {
    expect(defaultConnectionScopes(withRequired(), "oauth", [])).toEqual(["openid"]);
    expect(
      defaultConnectionScopes(withRequired({ default_tools: ["read_tool"] }), "oauth", []).sort(),
    ).toEqual(["openid", "read:org"]);
  });
});

// ─────────────────────────────────────────────
// requiredScopesForAgent — per-auth catalog filter
//
// The agent's `scopes` selection names no auth and is validated at publish
// against the UNION of every auth's catalog (`getAvailableScopes`), while the
// connect kickoff is per-auth. Relaying a sibling auth's scope as this auth's
// `required_scopes` made the kickoff reject the platform's own value.
// ─────────────────────────────────────────────

describe("requiredScopesForAgent — per-auth scope_catalog", () => {
  /** Two oauth2 auths, each advertising a catalog the other does not. */
  function twoAuthManifest(catalogOnA = true): IntegrationManifest {
    const oauth = {
      type: "oauth2",
      issuer: "https://accounts.google.com",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://oauth2.googleapis.com/token",
      authorized_uris: ["https://gmail.googleapis.com/**"],
      delivery: {
        http: {
          in: "header",
          name: "Authorization",
          prefix: "Bearer ",
          value: "{$credential.access_token}",
        },
      },
    };
    return parse(
      baseManifest({
        tools_policy: { read_tool: { required_scopes: { a: ["a:read"], b: ["b:read"] } } },
        auths: {
          a: {
            ...oauth,
            ...(catalogOnA ? { scope_catalog: [{ value: "a:read", label: "A read" }] } : {}),
          },
          b: {
            ...oauth,
            scope_catalog: [
              { value: "b:read", label: "B read" },
              { value: "b:write", label: "B write" },
            ],
          },
        },
      }),
    );
  }

  it("drops an agent scope declared only by the SIBLING auth's catalog", () => {
    expect(
      requiredScopesForAgent({
        manifest: twoAuthManifest(),
        authKey: "a",
        agentTools: [],
        agentScopes: ["b:write"],
        blockedTools: [],
      }),
    ).toEqual([]);
  });

  it("keeps an agent scope the target auth's own catalog declares", () => {
    expect(
      requiredScopesForAgent({
        manifest: twoAuthManifest(),
        authKey: "a",
        agentTools: [],
        agentScopes: ["a:read"],
        blockedTools: [],
      }),
    ).toEqual(["a:read"]);
  });

  it("keeps everything when the target auth declares no catalog", () => {
    // No closed set to filter against — the IdP arbitrates at consent time.
    expect(
      requiredScopesForAgent({
        manifest: twoAuthManifest(false),
        authKey: "a",
        agentTools: [],
        agentScopes: ["b:write", "anything"],
        blockedTools: [],
      }).sort(),
    ).toEqual(["anything", "b:write"]);
  });

  it("leaves tool-contributed scopes alone — they are per-auth already", () => {
    // A tool scope the target auth's catalog does NOT declare, which is the
    // only shape that can tell the filter apart: with a catalogued scope the
    // assertion holds whether or not tool scopes are filtered. The schema
    // cannot express it (cross-field rule 4 makes `required_scopes[auth]` a
    // subset of that auth's catalog), so it is written onto the parsed
    // manifest — the helper's contract is what is under test: the filter is
    // keyed to the agent's auth-less `scopes` selection, never to the
    // per-auth tool map.
    const manifest = twoAuthManifest();
    (
      manifest as unknown as {
        tools_policy: Record<string, { required_scopes: Record<string, string[]> }>;
      }
    ).tools_policy.read_tool!.required_scopes.b = ["b:undeclared"];
    expect(
      requiredScopesForAgent({
        manifest,
        authKey: "b",
        agentTools: ["read_tool"],
        agentScopes: undefined,
        blockedTools: [],
      }),
    ).toEqual(["b:undeclared"]);
  });

  it("missingScopesForConnection inherits the filter", () => {
    // A connection on auth `a` is not under-scoped for a scope only `b`
    // advertises — nothing could ever grant it there.
    expect(
      missingScopesForConnection({
        manifest: twoAuthManifest(),
        authKey: "a",
        granted: ["a:read"],
        agentTools: [],
        agentScopes: ["b:write"],
        blockedTools: [],
      }),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// partitionScopesByAuthCatalog — the single definition of catalog membership
// (moved here from `apps/api/test/unit/services/integration-manifest-helpers.test.ts`
// when the api-side complement was folded into this helper).
// ─────────────────────────────────────────────

describe("partitionScopesByAuthCatalog", () => {
  const auth = { scope_catalog: [{ value: "gmail.readonly" }, { value: "gmail.send" }] };

  it("declares every scope the auth's catalog lists, in caller order", () => {
    expect(partitionScopesByAuthCatalog(auth, ["gmail.send", "gmail.readonly"])).toEqual({
      declared: ["gmail.send", "gmail.readonly"],
      undeclared: [],
    });
  });

  it("splits a mixed request, deduping the undeclared half in caller order", () => {
    expect(
      partitionScopesByAuthCatalog(auth, [
        "gmail.send",
        "drive.file",
        "gmail.modify",
        "drive.file",
      ]),
    ).toEqual({ declared: ["gmail.send"], undeclared: ["drive.file", "gmail.modify"] });
  });

  it("declares everything when the auth declares no catalog", () => {
    // No catalog = no closed set: the IdP arbitrates at consent time, the same
    // contract `validateAgentIntegrationScopes` applies to an agent selection.
    for (const none of [{}, { scope_catalog: [] }, undefined]) {
      expect(partitionScopesByAuthCatalog(none, ["anything.at.all"])).toEqual({
        declared: ["anything.at.all"],
        undeclared: [],
      });
    }
  });

  it("is keyed by ONE auth — a sibling auth's catalog does not widen it", () => {
    // The connect kickoff is keyed by `authKey`, so unlike the agent-manifest
    // side (`getAvailableScopes`, which unions every auth) a scope advertised
    // only by a sibling auth stays undeclared here.
    expect(partitionScopesByAuthCatalog(auth, ["calendar.events"])).toEqual({
      declared: [],
      undeclared: ["calendar.events"],
    });
  });

  it("accepts an empty request", () => {
    expect(partitionScopesByAuthCatalog(auth, [])).toEqual({ declared: [], undeclared: [] });
    expect(partitionScopesByAuthCatalog(auth, undefined)).toEqual({
      declared: [],
      undeclared: [],
    });
  });
});

describe("missingScopesForConnection", () => {
  const m = scopedManifest();

  it("reports scopes the grant lacks (after implies expansion)", () => {
    expect(
      missingScopesForConnection({
        manifest: m,
        authKey: "oauth",
        granted: ["write:org"],
        agentTools: ["read_tool", "admin_tool"],
        agentScopes: undefined,
        blockedTools: [],
      }),
    ).toEqual(["admin:org"]);
  });

  it("returns [] when the grant covers everything", () => {
    expect(
      missingScopesForConnection({
        manifest: m,
        authKey: "oauth",
        granted: ["admin:org"],
        agentTools: ["read_tool", "admin_tool"],
        agentScopes: undefined,
        blockedTools: [],
      }),
    ).toEqual([]);
  });

  it("returns [] for a non-oauth2 auth even with declared scopes", () => {
    const api = parse(
      baseManifest({
        source: { kind: "none" },
        auths: {
          key: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api/**"],
            delivery: { env: { K: { value: "{$credential.k}" } } },
          },
        },
      }),
    );
    expect(
      missingScopesForConnection({
        manifest: api,
        authKey: "key",
        granted: [],
        agentTools: undefined,
        agentScopes: ["whatever"],
        blockedTools: [],
      }),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// connectableAuthKeysForAgent
// ─────────────────────────────────────────────

describe("connectableAuthKeysForAgent", () => {
  it("returns [] when the agent picked nothing", () => {
    expect(connectableAuthKeysForAgent(multiAuthManifest_(), undefined, undefined)).toEqual([]);
    expect(connectableAuthKeysForAgent(multiAuthManifest_(), [], [])).toEqual([]);
  });

  it("offers EVERY declared auth as a candidate, not just the scope-anchored one", () => {
    // The scope-anchor pins list_issues to oauth, but a pat connection serves
    // it equally — the picker must offer both (this is the schedule-override bug).
    const m = parse(multiAuthManifest({ list_issues: { required_scopes: { oauth: ["repo"] } } }));
    expect(connectableAuthKeysForAgent(m, ["list_issues"], undefined).sort()).toEqual([
      "oauth",
      "pat",
    ]);
  });

  it("offers all declared auths on scope-only selection too", () => {
    const m = parse(multiAuthManifest({}));
    expect(connectableAuthKeysForAgent(m, undefined, ["repo"]).sort()).toEqual(["oauth", "pat"]);
  });

  it("single-auth integration returns the lone auth", () => {
    expect(connectableAuthKeysForAgent(scopedManifest(), ["read_tool"], undefined)).toEqual([
      "oauth",
    ]);
  });

  it('wildcard tools="*" returns every declared auth (picker offers all candidates)', () => {
    // The wildcard form is an "active selection" — the picker MUST offer every
    // declared auth as a connection candidate, mirroring the multi-tool case.
    expect(connectableAuthKeysForAgent(multiAuthManifest_(), "*", undefined).sort()).toEqual([
      "oauth",
      "pat",
    ]);
  });

  it("offers declared auths for an api_call integration with no tools/scopes", () => {
    // api_call-only integration (source.kind "none", api vendor extension):
    // the agent consumes it via api_call with an explicit auth_key pin, so it
    // has no tools/scopes yet still needs a connection. The picker MUST offer
    // it — this is the empty schedule-override box bug.
    const m = parse(
      baseManifest({
        source: { kind: "none" },
        auths: {
          primary: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api/**"],
            delivery: { env: { K: { value: "{$credential.k}" } } },
          },
        },
        _meta: { "dev.appstrate/api": { auths: { primary: {} } } },
      }),
    );
    expect(connectableAuthKeysForAgent(m, undefined, undefined)).toEqual(["primary"]);
  });
});

function multiAuthManifest_(): IntegrationManifest {
  return parse(multiAuthManifest({}));
}

// ─────────────────────────────────────────────
// validateAgentIntegrationScopes
// ─────────────────────────────────────────────

describe("validateAgentIntegrationScopes", () => {
  const m = scopedManifest();

  it("returns no errors for an empty selection", () => {
    expect(validateAgentIntegrationScopes({ id: "@official/gmail" }, m)).toEqual([]);
  });

  it("refuses a scope that is not one OAuth scope token, catalog or not", () => {
    const noCatalog = { ...m, auths: { primary: { type: "api_key" } } } as unknown as typeof m;
    for (const manifest of [m, noCatalog]) {
      const errors = validateAgentIntegrationScopes(
        { id: "@official/gmail", scopes: ["read write"] },
        manifest,
      );
      expect(errors.map((e) => [e.field, e.code])).toContainEqual([
        "integrations_configuration.@official/gmail.scopes",
        "invalid_format",
      ]);
    }
  });

  it("accepts a subset selection of declared tools and catalog scopes", () => {
    expect(
      validateAgentIntegrationScopes(
        { id: "@official/gmail", tools: ["read_tool"], scopes: ["read:org"] },
        m,
      ),
    ).toEqual([]);
  });

  it("flags an unknown tool", () => {
    const errs = validateAgentIntegrationScopes({ id: "@official/gmail", tools: ["nope"] }, m);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.code).toBe("unknown_tool");
  });

  it("flags a scope outside the catalog", () => {
    const errs = validateAgentIntegrationScopes({ id: "@official/gmail", scopes: ["bogus"] }, m);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.code).toBe("scope_not_in_catalog");
  });

  it("accepts the synthetic api_call tool on an api_call integration", () => {
    const api = parse(
      baseManifest({
        source: { kind: "none" },
        auths: {
          key: {
            type: "api_key",
            credentials: { schema: { type: "object", properties: {} } },
            authorized_uris: ["https://api/**"],
            delivery: { env: { K: { value: "{$credential.k}" } } },
          },
        },
        tools_policy: { real_tool: { required_scopes: {} } },
        _meta: { "dev.appstrate/api": { auths: { key: {} } } },
      }),
    );
    expect(
      validateAgentIntegrationScopes({ id: "@official/gmail", tools: [API_CALL_TOOL_NAME] }, api),
    ).toEqual([]);
  });

  it('accepts tools: "*" when the integration declares allow_undeclared_tools: true', () => {
    const wildcardOk = parse(
      baseManifest({
        allow_undeclared_tools: true,
        auths: {
          oauth: {
            type: "oauth2",
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            authorized_uris: ["https://gmail.googleapis.com/**"],
            required_scopes: ["read"],
            delivery: {
              http: {
                in: "header",
                name: "Authorization",
                prefix: "Bearer ",
                value: "{$credential.access_token}",
              },
            },
          },
        },
      }),
    );
    expect(
      validateAgentIntegrationScopes({ id: "@official/gmail", tools: "*" }, wildcardOk),
    ).toEqual([]);
  });

  it('rejects tools: "*" when the integration does NOT declare allow_undeclared_tools', () => {
    const errs = validateAgentIntegrationScopes({ id: "@official/gmail", tools: "*" }, m);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.code).toBe("wildcard_not_authorized");
    expect(errs[0]!.field).toBe("integrations_configuration.@official/gmail.tools");
  });
});

// ─────────────────────────────────────────────
// `_meta` namespace key validation
// ─────────────────────────────────────────────
//
// AFPS 0.1 Appendix B defines META_NAMESPACE_KEY as a strict regex (an OPTIONAL
// reverse-DNS namespace + `/` + identifier, or a bare identifier). As of AFPS
// 0.1 the upstream `@afps-spec/schema` `metaSchema` is STRICT: it enforces that
// pattern AND folds in a reserved-prefix negative-lookahead, hard-rejecting both
// malformed namespace keys and the §10 reserved `mcp/` / `modelcontextprotocol/`
// prefixes at parse time.
//
// Per §10.1, consumers MUST NOT reject WELL-FORMED but unknown `_meta` keys —
// but a MALFORMED key makes the package malformed, which §2 says consumers MUST
// reject. appstrate delegates entirely to the upstream schema (no local refine).
describe("_meta namespace key validation (delegated to upstream 0.1 schema)", () => {
  it("rejects _meta keys that do not match META_NAMESPACE_KEY regex (§2 malformed key)", () => {
    const r = metaSchema.safeParse({ "BAD KEY": {} });
    expect(r.success).toBe(false);
  });

  it("rejects _meta keys using the reserved `mcp/` prefix per AFPS §10", () => {
    const r = metaSchema.safeParse({ "mcp/reserved": {} });
    expect(r.success).toBe(false);
    // The rejection now comes from the upstream Zod regex (reserved-prefix
    // negative-lookahead), not a custom appstrate message — assert the
    // offending key is referenced rather than a specific message string.
    if (!r.success) {
      expect(r.error.issues.some((i) => i.path.includes("mcp/reserved"))).toBe(true);
    }
  });

  it("rejects _meta keys using the reserved `modelcontextprotocol/` prefix per AFPS §10", () => {
    const r = metaSchema.safeParse({ "modelcontextprotocol/x": {} });
    expect(r.success).toBe(false);
  });

  it("rejects _meta keys whose namespace contains uppercase letters (§2 malformed key)", () => {
    // Appendix B requires lowercase namespace segments — a `/`-prefixed key whose
    // namespace has uppercase is malformed and is hard-rejected by the upstream
    // 0.1 schema (only WELL-FORMED unknown keys are tolerated per §10.1).
    const r = metaSchema.safeParse({ "dev.AFPS/x": {} });
    expect(r.success).toBe(false);
  });

  it("accepts the transitional `dev.appstrate.afps/` alias (spec editorial note §10)", () => {
    const r = metaSchema.safeParse({ "dev.appstrate.afps/x": {} });
    expect(r.success).toBe(true);
  });

  it("accepts a vendor reverse-DNS _meta key (`dev.appstrate/foo`)", () => {
    const r = metaSchema.safeParse({ "dev.appstrate/foo": {} });
    expect(r.success).toBe(true);
  });
});

// An api-only integration (source.kind "none") exposing `api_call` on `key`.
// For a "none" source the full tool catalog is knowable from this manifest
// alone, so array membership is validated.
function apiManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return baseManifest({
    source: { kind: "none" },
    auths: {
      key: {
        type: "api_key",
        credentials: { schema: { type: "object", properties: {} } },
        authorized_uris: ["https://api/**"],
        delivery: { env: { K: { value: "{$credential.k}" } } },
      },
    },
    _meta: { "dev.appstrate/api": { auths: { key: {} } } },
    ...overrides,
  });
}

describe("integrationManifestSchema — default_tools (AFPS §4.4)", () => {
  it("accepts default_tools naming a real exposed tool (api_call) on an api-only source", () => {
    const r = integrationManifestSchema.safeParse(apiManifest({ default_tools: ["api_call"] }));
    expect(r.success).toBe(true);
  });

  it("rejects a default_tools entry that is not an exposed tool (source none → catalog known)", () => {
    expect(errorPaths(apiManifest({ default_tools: ["api_call", "nope"] }))).toContain(
      "default_tools",
    );
  });

  it("rejects a non-string / non-wildcard default_tools value", () => {
    expect(errorPaths(apiManifest({ default_tools: [42] }))).toContain("default_tools");
    expect(errorPaths(apiManifest({ default_tools: "all" }))).toContain("default_tools");
  });

  it('rejects default_tools "*" without allow_undeclared_tools', () => {
    expect(errorPaths(apiManifest({ default_tools: "*" }))).toContain("default_tools");
  });

  it('accepts default_tools "*" when allow_undeclared_tools is true', () => {
    const r = integrationManifestSchema.safeParse(
      apiManifest({ default_tools: "*", allow_undeclared_tools: true }),
    );
    expect(r.success).toBe(true);
  });

  it("does not validate array membership for non-none sources (a remote catalog lives upstream)", () => {
    // A remote source's authoritative tool list is the upstream MCP server's,
    // unknowable in a pure-manifest superRefine — so an arbitrary name is left
    // for runtime rather than falsely rejected.
    const r = integrationManifestSchema.safeParse(
      baseManifest({ default_tools: ["some_remote_tool"] }),
    );
    expect(r.success).toBe(true);
  });
});

describe("findUnexposedDefaultTools — write-path default_tools policy", () => {
  const REMOTE = baseManifest().source;
  const LOCAL = LOCAL_SOURCE;
  const SERVER_TOOLS = [{ name: "search" }, { name: "send" }];
  /** A local integration declaring `tools` on its server: its catalog is then known. */
  const localWithTools = (overrides: Record<string, unknown> = {}) =>
    baseManifest({
      source: { kind: "local", server: { ...LOCAL.server, tools: SERVER_TOOLS } },
      ...overrides,
    });
  const FOREIGN_META = { "dev.appstrate/api": { auths: { key: {} } }, "com.example/tools": {} };
  const unexposed = (name: string) => ({
    path: ["default_tools"],
    message: `default_tools contains "${name}" which is not a tool this integration exposes`,
  });
  /** A remote integration declaring policy for `search` and `send`. */
  const remote = (overrides: Record<string, unknown> = {}) =>
    baseManifest({ tools_policy: { search: {}, send: {} }, ...overrides });
  const local = (overrides: Record<string, unknown> = {}) =>
    baseManifest({ source: LOCAL, ...overrides });
  /** The schema reads the manifest and the policy finds nothing in it. */
  function expectNothing(manifest: Record<string, unknown>) {
    expect(errorPaths(manifest)).toEqual([]);
    expect(findUnexposedDefaultTools(manifest)).toEqual([]);
  }
  /** The policy refuses `names` in a manifest the schema still reads. */
  function expectRefusedOnWrite(manifest: Record<string, unknown>, names: string[]) {
    expect(findUnexposedDefaultTools(manifest)).toEqual(names.map(unexposed));
    expect(errorPaths(manifest)).toEqual([]);
  }
  /** The policy and the schema refuse `name` with the same issue. */
  function expectRefusedBySchema(manifest: Record<string, unknown>, name: string) {
    expect(findUnexposedDefaultTools(manifest)).toEqual([unexposed(name)]);
    const r = integrationManifestSchema.safeParse(manifest);
    expect(r.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      unexposed(name),
    ]);
  }

  describe("remote source", () => {
    it("refuses a name outside a declared tools_policy, which the schema still reads", () => {
      expectRefusedOnWrite(remote({ default_tools: ["search", "serach"] }), ["serach"]);
      expectNothing(remote({ default_tools: ["search", "send"] }));
    });

    it("leaves a name unjudged when it declares no tools_policy", () => {
      expectNothing(baseManifest({ default_tools: ["some_remote_tool"] }));
      expectNothing(apiManifest({ source: REMOTE, default_tools: ["notion-search"] }));
    });

    it("refuses a name listed in hidden_tools, with and without a tools_policy", () => {
      const hidden = { default_tools: ["search", "send"], hidden_tools: ["send"] };
      expectRefusedOnWrite(remote(hidden), ["send"]);
      expectRefusedOnWrite(baseManifest(hidden), ["send"]);
    });

    it("refuses every entry of a tools_policy that hidden_tools empties", () => {
      const manifest = remote({ default_tools: ["search"], hidden_tools: ["search", "send"] });
      expectRefusedOnWrite(manifest, ["search"]);
    });

    it("refuses a name a connect.tool references", () => {
      const session = {
        type: "custom",
        credentials: { schema: { type: "object", properties: { token: { type: "string" } } } },
        authorized_uris: ["https://api.example.com/**"],
        connect: { tool: { name: "perform_login" } },
        delivery: { env: { TOKEN: { value: "{$credential.token}" } } },
      };
      expectRefusedOnWrite(
        baseManifest({ auths: { session }, default_tools: ["search", "perform_login"] }),
        ["perform_login"],
      );
    });

    it("refuses the upload companion of a hidden api_call", () => {
      const manifest = apiManifest({
        source: REMOTE,
        _meta: { "dev.appstrate/api": { auths: { key: { upload_protocols: ["tus"] } } } },
        default_tools: ["api_upload"],
      });
      expectNothing(manifest);
      expectRefusedOnWrite({ ...manifest, hidden_tools: ["api_call"] }, ["api_upload"]);
    });

    it("accepts api_call beside a tools_policy only where _meta exposes it", () => {
      const policed = { tools_policy: { search: {} }, default_tools: ["search", "api_call"] };
      expectNothing(apiManifest({ source: REMOTE, ...policed }));
      expectRefusedOnWrite(baseManifest(policed), ["api_call"]);
    });

    it("ignores a source.server.tools, which only a local source has", () => {
      expectNothing(baseManifest({ default_tools: ["nope"] }));
    });
  });

  describe("none source", () => {
    it("refuses a name outside the api tools when every root _meta key is Appstrate's", () => {
      expectNothing(apiManifest({ default_tools: ["api_call"] }));
      expectRefusedBySchema(apiManifest({ default_tools: ["api_call", "nope"] }), "nope");
    });

    it("refuses any name when the manifest carries no _meta", () => {
      expectRefusedBySchema(
        apiManifest({ _meta: undefined, default_tools: ["api_call"] }),
        "api_call",
      );
    });

    it("leaves a name unjudged when another vendor's root _meta key may supply it", () => {
      expectNothing(apiManifest({ _meta: FOREIGN_META, default_tools: ["api_call", "nope"] }));
    });

    it("reads another vendor's key in a _meta at any depth, not at the root alone", () => {
      const withAuthMeta = (meta: Record<string, unknown>) => {
        const manifest = apiManifest({ default_tools: ["api_call", "nope"] });
        const auths = manifest.auths as { key: Record<string, unknown> };
        return { ...manifest, auths: { key: { ...auths.key, _meta: meta } } };
      };
      expectNothing(withAuthMeta({ "com.example/tools": {} }));
      expectRefusedBySchema(withAuthMeta({ "dev.appstrate/auth": { required: true } }), "nope");
    });

    it("still refuses a hidden name beside another vendor's root _meta key", () => {
      expectRefusedBySchema(
        apiManifest({ _meta: FOREIGN_META, default_tools: ["nope"], hidden_tools: ["nope"] }),
        "nope",
      );
    });
  });

  describe("local source", () => {
    it("leaves a name unjudged when source.server declares no tools", () => {
      expectNothing(local({ default_tools: ["nope"] }));
      expectNothing(local({ default_tools: ["nope"], tools_policy: { search: {} } }));
    });

    it("refuses a name source.server.tools does not hold, which the schema still reads", () => {
      expectRefusedOnWrite(localWithTools({ default_tools: ["search", "nope"] }), ["nope"]);
    });

    it("finds nothing when source.server.tools holds every name", () => {
      expectNothing(localWithTools({ default_tools: ["search", "send"] }));
    });

    it("accepts api_call beside source.server.tools only where _meta exposes it", () => {
      const defaultTools = ["search", API_CALL_TOOL_NAME];
      expectNothing(
        apiManifest({
          source: { kind: "local", server: { ...LOCAL.server, tools: SERVER_TOOLS } },
          default_tools: defaultTools,
        }),
      );
      expectRefusedOnWrite(localWithTools({ default_tools: defaultTools }), [API_CALL_TOOL_NAME]);
    });

    it("refuses a hidden name with and without source.server.tools", () => {
      const hidden = { default_tools: ["search", "send"], hidden_tools: ["send"] };
      expectRefusedOnWrite(local(hidden), ["send"]);
      expectRefusedOnWrite(localWithTools(hidden), ["send"]);
    });
  });

  it("reports a name listed twice once", () => {
    expectRefusedBySchema(apiManifest({ default_tools: ["nope", "api_call", "nope"] }), "nope");
    const manifest = local({ default_tools: ["send", "send"], hidden_tools: ["send"] });
    expectRefusedOnWrite(manifest, ["send"]);
  });

  it('finds nothing for the wildcard "*", an empty array or an absent default', () => {
    expectNothing(
      apiManifest({ default_tools: "*", allow_undeclared_tools: true, hidden_tools: ["api_call"] }),
    );
    expectNothing(localWithTools({ default_tools: [] }));
    expectNothing(localWithTools());
  });

  it("leaves a non-string entry to the schema", () => {
    const manifest = localWithTools({ default_tools: [42] });
    expect(findUnexposedDefaultTools(manifest)).toEqual([]);
    expect(errorPaths(manifest)).toContain("default_tools");
  });

  it("finds nothing in a manifest the structural schema refuses", () => {
    expect(findUnexposedDefaultTools(null)).toEqual([]);
    const hidden = { default_tools: ["send"], hidden_tools: ["send"] };
    expect(findUnexposedDefaultTools(remote(hidden))).toEqual([unexposed("send")]);
    expect(findUnexposedDefaultTools(remote({ ...hidden, auths: { oauth: null } }))).toEqual([]);
  });
});

describe("readDefaultTools", () => {
  const mk = (d: unknown) => ({ default_tools: d }) as unknown as IntegrationManifest;

  it("reads a string array", () => {
    expect(readDefaultTools(mk(["api_call"]))).toEqual(["api_call"]);
  });
  it("reads the wildcard literal", () => {
    expect(readDefaultTools(mk("*"))).toBe("*");
  });
  it("returns undefined when absent", () => {
    expect(readDefaultTools({} as IntegrationManifest)).toBeUndefined();
  });
  it("returns undefined for malformed values (defence in depth)", () => {
    expect(readDefaultTools(mk([1, 2]))).toBeUndefined();
    expect(readDefaultTools(mk("all"))).toBeUndefined();
    expect(readDefaultTools(mk(null))).toBeUndefined();
  });
});

describe("resolveEffectiveToolSelection", () => {
  const withDefault = (d: unknown) => ({ default_tools: d }) as unknown as IntegrationManifest;
  const noDefault = {} as IntegrationManifest;

  it("an explicit array selection wins over the default", () => {
    expect(resolveEffectiveToolSelection(["x"], withDefault(["api_call"]))).toEqual(["x"]);
  });
  it("an explicit empty array overrides the default (zero tools)", () => {
    expect(resolveEffectiveToolSelection([], withDefault(["api_call"]))).toEqual([]);
  });
  it("an explicit wildcard wins over the default", () => {
    expect(resolveEffectiveToolSelection("*", withDefault(["api_call"]))).toBe("*");
  });
  it("an undefined selection falls back to the declared default", () => {
    expect(resolveEffectiveToolSelection(undefined, withDefault(["api_call"]))).toEqual([
      "api_call",
    ]);
  });
  it("an undefined selection with no declared default stays undefined", () => {
    expect(resolveEffectiveToolSelection(undefined, noDefault)).toBeUndefined();
  });
});

describe("apiCallGrant", () => {
  const CALL = "api_call";
  const UPLOAD = "api_upload";
  type Selection = readonly string[] | "*" | undefined;
  type Row = [withheld: string[], call: boolean, upload: boolean, lost: string[]];
  const pair = { toolName: CALL, uploadToolName: UPLOAD };

  const both: Row[] = [
    [[], true, true, []],
    [[CALL], false, false, [CALL, UPLOAD]],
    [[UPLOAD], true, false, [UPLOAD]],
    [[CALL, UPLOAD], false, false, [CALL, UPLOAD]],
  ];
  const callAlone: Row[] = [
    [[], true, true, []],
    [[CALL], false, false, [CALL]],
    [[UPLOAD], true, false, [UPLOAD]],
    [[CALL, UPLOAD], false, false, [CALL]],
  ];
  const uploadAlone: Row[] = [
    [[], true, true, []],
    [[CALL], false, false, [UPLOAD]],
    [[UPLOAD], false, false, [UPLOAD]],
    [[CALL, UPLOAD], false, false, [UPLOAD]],
  ];
  const neither: Row[] = [[], [CALL], [UPLOAD], [CALL, UPLOAD]].map((w) => [w, false, false, []]);
  const table: [Selection, Row[]][] = [
    ["*", both],
    [[CALL, UPLOAD], both],
    [[CALL], callAlone],
    [[CALL, "search"], callAlone],
    [[UPLOAD], uploadAlone],
    [[UPLOAD, "search"], uploadAlone],
    [["search"], neither],
    [[], neither],
    [undefined, neither],
  ];
  for (const [selection, rows] of table) {
    for (const [withheld, call, upload, lost] of rows) {
      it(`selection ${JSON.stringify(selection)}, withheld ${JSON.stringify(withheld)}`, () => {
        expect(apiCallGrant(pair, selection, new Set(withheld))).toEqual({ call, upload, lost });
      });
    }
  }

  it("without an upload companion, loses its api_call alone", () => {
    const alone = { toolName: CALL };
    expect(apiCallGrant(alone, "*", new Set([UPLOAD]))).toEqual({
      call: true,
      upload: false,
      lost: [],
    });
    expect(apiCallGrant(alone, "*", new Set([CALL])).lost).toEqual([CALL]);
  });
});

describe("selectedApiCallConfigs", () => {
  const apiKeyAuth = (env: string) => ({
    type: "api_key",
    credentials: { schema: { type: "object", properties: {} } },
    authorized_uris: ["https://api/**"],
    delivery: { env: { [env]: { value: "{$credential.k}" } } },
  });
  const m = parse(
    baseManifest({
      source: { kind: "none" },
      auths: { key: apiKeyAuth("K"), alt: apiKeyAuth("K2") },
      _meta: { "dev.appstrate/api": { auths: { key: { upload_protocols: ["tus"] }, alt: {} } } },
    }),
  );
  const authKeys = (selection: readonly string[] | "*" | undefined) =>
    selectedApiCallConfigs(m, selection).map((cfg) => cfg.authKey);

  it("grants every api_call under the wildcard", () => {
    expect(authKeys("*")).toEqual(["key", "alt"]);
  });
  it("grants an api_call picked by its own name", () => {
    expect(authKeys(["api_call__alt"])).toEqual(["alt"]);
  });
  it("grants an api_call picked through its api_upload companion", () => {
    expect(authKeys(["api_upload__key"])).toEqual(["key"]);
  });
  it("grants none for an undefined, empty or unrelated selection", () => {
    expect(authKeys(undefined)).toEqual([]);
    expect(authKeys([])).toEqual([]);
    expect(authKeys(["search"])).toEqual([]);
  });
});

describe("connection variables (§7.12) — rule (1g) and the write-path rules", () => {
  const bearer = {
    http: {
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "{$credential.access_token}",
    },
  };
  const variables = {
    schema: {
      type: "object",
      properties: { base_url: { type: "string", format: "uri" }, tenant: { type: "string" } },
      required: ["base_url", "tenant"],
    },
  };
  function selfHosted(auth: Record<string, unknown>): Record<string, unknown> {
    return baseManifest({
      source: {
        kind: "remote",
        remote: { url: "{$variable.base_url}/api/v4/mcp", transport: "streamable-http" },
      },
      variables,
      auths: { oauth: { type: "oauth2", delivery: bearer, ...auth } },
    });
  }
  function apiKey(auth: Record<string, unknown>): Record<string, unknown> {
    return baseManifest({
      source: { kind: "none" },
      variables,
      auths: {
        key: {
          type: "api_key",
          credentials: {
            schema: {
              type: "object",
              required: ["token"],
              properties: { token: { type: "string" } },
            },
          },
          delivery: {
            http: { in: "header", name: "Authorization", value: "{$credential.token}" },
          },
          ...auth,
        },
      },
    });
  }
  const messagesAt = (raw: Record<string, unknown>, path: string) =>
    (integrationManifestSchema.safeParse(raw).error?.issues ?? [])
      .filter((i) => i.path.join(".") === path)
      .map((i) => i.message);

  it("accepts an oauth2 authorized_uris entry on the variable choosing its upstream", () => {
    const m = selfHosted({ authorized_uris: ["{$variable.base_url}/api/v4/**"] });
    expect(errorPaths(m)).toEqual([]);
    expect(findUnboundedInjectedCredentials(m)).toEqual([]);
    expect(findUnevaluableExpressions(m)).toEqual([]);
  });

  it("still refuses a {$credential} entry on oauth2", () => {
    const m = selfHosted({
      authorized_uris: ["{$variable.base_url}/api/v4/**", "{$credential.site}/**"],
    });
    expect(messagesAt(m, "auths.oauth.authorized_uris.1")).toContainEqual(
      expect.stringContaining("forbidden on an oauth2 auth"),
    );
    expect(messagesAt(m, "auths.oauth.authorized_uris.0")).toEqual([]);
  });

  it("accepts variable entries in the URL form and in the host of the authority form", () => {
    const m = apiKey({
      authorized_uris: ["{$variable.base_url}/**", "https://{$variable.tenant}.example.com/**"],
    });
    expect(errorPaths(m)).toEqual([]);
    expect(findUnboundedInjectedCredentials(m)).toEqual([]);
    expect(findUnevaluableExpressions(m)).toEqual([]);
  });

  it("leaves the form of a variable entry to @afps-spec/schema, once", () => {
    const m = apiKey({
      authorized_uris: [
        "https://api.example.com/{$variable.tenant}/**",
        "{$variable.tenant}.example.com/**",
      ],
    });
    for (const i of [0, 1]) {
      expect(messagesAt(m, `auths.key.authorized_uris.${i}`)).toEqual([
        expect.stringContaining("takes the URL form or the authority form"),
      ]);
    }
  });

  it("findUnevaluableExpressions accepts declared variables and refuses undeclared ones", () => {
    const m = apiKey({
      authorized_uris: ["{$variable.base_url}/**", "{$variable.other}/**"],
      delivery: {
        env: {
          BASE: { value: "{$variable.base_url}" },
          OTHER: { value: "{$variable.missing}" },
          BAD: { value: "{$variables.base_url}" },
        },
      },
    });
    expect(findUnevaluableExpressions(m).map((v) => [v.path.join("."), v.message])).toEqual([
      ["auths.key.delivery.env.OTHER", expect.stringContaining("{$variable.missing}")],
      ["auths.key.delivery.env.BAD", expect.stringContaining("'{$variables.base_url}'")],
      ["auths.key.authorized_uris.1", expect.stringContaining("{$variable.other}")],
    ]);
    const { variables: _, ...undeclared } = m;
    expect(findUnevaluableExpressions(undeclared).map((v) => v.path.join("."))).toEqual([
      "auths.key.delivery.env.BASE",
      "auths.key.delivery.env.OTHER",
      "auths.key.delivery.env.BAD",
      "auths.key.authorized_uris.0",
      "auths.key.authorized_uris.1",
    ]);
  });

  it("findUnevaluableExpressions refuses a variable in a login request url", () => {
    const login = {
      login: {
        request: {
          method: "POST",
          url: "{$variable.base_url}/login",
          content_type: "application/x-www-form-urlencoded",
          body: "p={{password}}",
        },
        outputs: { token: "$response.body#/token" },
      },
    };
    expect(
      findUnevaluableExpressions({ ...customWithConnect(login), variables }).map((v) =>
        v.path.join("."),
      ),
    ).toEqual(["auths.session.connect.login.request.url"]);
  });
});

describe("unauthenticated integrations (AFPS §7.2)", () => {
  const { auths: _auths, ...unauthenticated } = baseManifest({ schema_version: "0.3" });

  it("parses a remote integration without auths, and names it unauthenticated", () => {
    expect(isUnauthenticatedIntegration(parse(unauthenticated))).toBe(true);
    expect(isUnauthenticatedIntegration(parse(baseManifest()))).toBe(false);
  });

  it("refuses an empty auths map and a none source without auths", () => {
    expect(errorPaths({ ...unauthenticated, auths: {} })).not.toEqual([]);
    expect(errorPaths({ ...unauthenticated, source: { kind: "none" } })).not.toEqual([]);
  });

  it("refuses variables on the write path: no connection could hold their values", () => {
    const withVariables = {
      ...unauthenticated,
      source: {
        kind: "remote",
        remote: { url: "{$variable.base_url}/mcp", transport: "streamable-http" },
      },
      variables: {
        schema: {
          type: "object",
          properties: { base_url: { type: "string" } },
          required: ["base_url"],
        },
      },
    };
    expect(findConnectionlessVariables(withVariables)).toEqual([
      { path: ["variables"], message: expect.stringContaining("cannot declare variables") },
    ]);
    expect(findConnectionlessVariables(unauthenticated)).toEqual([]);
  });
});

describe('connection requirement (_meta["dev.appstrate/connection"])', () => {
  const optional = { [CONNECTION_META_KEY]: { requirement: "optional" } };
  const required = { [CONNECTION_META_KEY]: { requirement: "required" } };
  const { auths: _auths, ...noAuths } = baseManifest({ _meta: optional });
  const withRequiredAuth = (meta?: object) => {
    const base = baseManifest(meta ? { _meta: meta } : {}) as { auths: { oauth: object } };
    return {
      ...base,
      auths: { oauth: { ...base.auths.oauth, _meta: { [AUTH_META_KEY]: { required: true } } } },
    };
  };

  it("reads one enum, the per-auth required flag standing for `required` when it is absent", () => {
    expect(connectionRequirement(parse(baseManifest({ _meta: optional })))).toBe("optional");
    expect(connectionRequirement(parse(baseManifest({ _meta: required })))).toBe("required");
    expect(connectionRequirement(parse(baseManifest()))).toBeNull();
    expect(connectionRequirement(parse(withRequiredAuth()))).toBe("required");
    expect(connectionRequirement(parse(withRequiredAuth(required)))).toBe("required");
    expect(manifestHasRequiredAuth(parse(baseManifest({ _meta: required })))).toBe(true);
    expect(manifestHasRequiredAuth(parse(baseManifest({ _meta: optional })))).toBe(false);
    expect(manifestHasRequiredAuth(parse(withRequiredAuth()))).toBe(true);
    // The declared value alone: the per-auth flag states nothing at the integration level.
    expect(declaredConnectionRequirement(parse(baseManifest({ _meta: required })))).toBe(
      "required",
    );
    expect(declaredConnectionRequirement(parse(withRequiredAuth()))).toBeNull();
  });

  it("is optional only for a remote source declaring auths", () => {
    expect(isConnectionOptional(parse(baseManifest({ _meta: optional })))).toBe(true);
    // A value that cannot apply is ignored, never an error.
    expect(isConnectionOptional(parse(noAuths))).toBe(false);
    expect(
      isConnectionOptional(parse(baseManifest({ _meta: optional, source: LOCAL_SOURCE }))),
    ).toBe(false);
    expect(isConnectionOptional(parse(baseManifest()))).toBe(false);
    expect(
      isConnectionOptional(
        parse(baseManifest({ _meta: { [CONNECTION_META_KEY]: { requirement: "yes" } } })),
      ),
    ).toBe(false);
    // The retired boolean spelling states nothing.
    expect(
      isConnectionOptional(
        parse(baseManifest({ _meta: { [CONNECTION_META_KEY]: { optional: true } } })),
      ),
    ).toBe(false);
    // `required` holds on any source declaring auths, and on none without them.
    expect(
      connectionRequirement(parse(baseManifest({ _meta: required, source: LOCAL_SOURCE }))),
    ).toBe("required");
    const { auths: _a, ...requiredNoAuths } = baseManifest({ _meta: required });
    expect(connectionRequirement(parse(requiredNoAuths))).toBeNull();
  });

  it("refuses on the write path a value that cannot take effect, or is malformed", () => {
    const at = (manifest: unknown) =>
      findInvalidConnectionRequirement(manifest).map((issue) => issue.path.join("."));
    const field = `_meta.${CONNECTION_META_KEY}.requirement`;
    expect(at(baseManifest({ _meta: optional }))).toEqual([]);
    expect(at(baseManifest({ _meta: required }))).toEqual([]);
    expect(at(baseManifest({ _meta: required, source: LOCAL_SOURCE }))).toEqual([]);
    expect(at(baseManifest())).toEqual([]);
    expect(at(baseManifest({ _meta: { [CONNECTION_META_KEY]: {} } }))).toEqual([]);
    expect(at(noAuths)).toEqual([field]);
    expect(at({ ...noAuths, _meta: required })).toEqual([field]);
    expect(at(baseManifest({ _meta: optional, source: LOCAL_SOURCE }))).toEqual([field]);
    expect(at(baseManifest({ _meta: optional, source: { kind: "none" } }))).toEqual([field]);
    // Without a connection, no variable renders the URL.
    expect(
      at(
        baseManifest({
          _meta: optional,
          source: {
            kind: "remote",
            remote: { url: "https://{$variable.tenant}.example.test/mcp", transport: "sse" },
          },
        }),
      ),
    ).toEqual([field]);
    // A URL that only mentions a variable is not one a call without a connection can reach.
    expect(
      at(
        baseManifest({
          _meta: optional,
          source: {
            kind: "remote",
            remote: { url: "https://mcp.example.test/{$variable.}", transport: "sse" },
          },
        }),
      ),
    ).toEqual([field]);
    // The per-auth flag says the server does not work without a connection: only `optional`
    // contradicts it.
    expect(findInvalidConnectionRequirement(withRequiredAuth(optional))).toEqual([
      {
        path: ["_meta", CONNECTION_META_KEY, "requirement"],
        message: `_meta["${CONNECTION_META_KEY}"].requirement "optional" contradicts auth 'oauth' marked _meta["${AUTH_META_KEY}"].required: true`,
      },
    ]);
    expect(at(withRequiredAuth(required))).toEqual([]);
    // A stored manifest breaking the rule is not optional: the auth's flag reads `required`.
    expect(connectionRequirement(parse(withRequiredAuth(optional)))).toBe("required");
    expect(at(baseManifest({ _meta: { [CONNECTION_META_KEY]: { requirement: "yes" } } }))).toEqual([
      field,
    ]);
    expect(at(baseManifest({ _meta: { [CONNECTION_META_KEY]: { optional: true } } }))).toEqual([
      `_meta.${CONNECTION_META_KEY}`,
    ]);
    expect(at(baseManifest({ _meta: { [CONNECTION_META_KEY]: "yes" } }))).toEqual([
      `_meta.${CONNECTION_META_KEY}`,
    ]);
  });
});

describe("the replacement a publisher recommends", () => {
  const KEY = "dev.appstrate/replaced-by";
  const naming = (value: unknown) => baseManifest({ _meta: { [KEY]: value } });

  it("reads the integration named, and `null` when there is none or it is malformed", () => {
    expect(replacedByIntegration(naming({ integration: "@acme/new" }))).toBe("@acme/new");
    for (const manifest of [
      baseManifest(),
      naming({ integration: "new" }),
      naming({}),
      naming("@acme/new"),
      null,
    ]) {
      expect(replacedByIntegration(manifest)).toBeNull();
    }
  });

  it("refuses on the write path what is not another package's id, and nothing else", () => {
    const at = (manifest: unknown) =>
      findInvalidReplacement(manifest).map((issue) => issue.path.join("."));
    expect(at(baseManifest())).toEqual([]);
    expect(at(naming({ integration: "@acme/new" }))).toEqual([]);
    expect(at(naming({ integration: "new" }))).toEqual([`_meta.${KEY}.integration`]);
    expect(at(naming({}))).toEqual([`_meta.${KEY}.integration`]);
    expect(at(naming({ integration: "@acme/new", since: "1.0.0" }))).toEqual([`_meta.${KEY}`]);
    expect(at(naming("@acme/new"))).toEqual([`_meta.${KEY}`]);
    expect(at(naming({ integration: baseManifest().name }))).toEqual([`_meta.${KEY}.integration`]);
  });
});

describe("getLocalServer / getLocalServerTools", () => {
  it("reads source.server of a local integration", () => {
    const m = baseManifest({ source: LOCAL_SOURCE });
    expect(getLocalServer(m)).toEqual(LOCAL_SOURCE.server as unknown as LocalServer);
  });

  it("is null for a non-local source, a missing server and a malformed server", () => {
    expect(getLocalServer(baseManifest())).toBeNull();
    expect(getLocalServer(baseManifest({ source: { kind: "none" } }))).toBeNull();
    expect(getLocalServer(baseManifest({ source: { kind: "local" } }))).toBeNull();
    expect(getLocalServer(baseManifest({ source: { kind: "local", server: [] } }))).toBeNull();
    expect(
      getLocalServer(baseManifest({ source: { kind: "local", server: { type: "node" } } })),
    ).toBeNull();
    expect(getLocalServer(null)).toBeNull();
  });

  it("returns the advisory tools catalog, undefined when absent or not local", () => {
    const tools = [{ name: "search", description: "Search" }, { name: "send" }];
    const withTools = baseManifest({
      source: { kind: "local", server: { ...LOCAL_SOURCE.server, tools } },
    });
    expect(getLocalServerTools(withTools)).toEqual(tools);
    expect(getLocalServerTools(baseManifest({ source: LOCAL_SOURCE }))).toBeUndefined();
    expect(getLocalServerTools(baseManifest())).toBeUndefined();
  });

  it("keeps an explicitly empty catalog", () => {
    const m = baseManifest({
      source: { kind: "local", server: { ...LOCAL_SOURCE.server, tools: [] } },
    });
    expect(getLocalServerTools(m)).toEqual([]);
  });
});

describe("getLocalServerEnv", () => {
  const withServer = (mcp_config: Record<string, unknown>) =>
    baseManifest({
      source: { kind: "local", server: { ...LOCAL_SOURCE.server, mcp_config } },
    });

  it("returns the literal mcp_config.env entries", () => {
    expect(
      getLocalServerEnv(withServer({ command: "node", env: { MODE: "fast", REGION: "eu" } })),
    ).toEqual({ MODE: "fast", REGION: "eu" });
  });

  it("is empty when mcp_config declares no env", () => {
    expect(getLocalServerEnv(withServer({ command: "node" }))).toEqual({});
  });

  it("is empty for a remote manifest and for a manifest without a source", () => {
    expect(
      getLocalServerEnv(
        baseManifest({
          source: {
            kind: "remote",
            remote: { url: "https://x.test/mcp", transport: "streamable-http" },
          },
        }),
      ),
    ).toEqual({});
    expect(getLocalServerEnv(baseManifest())).toEqual({});
    expect(getLocalServerEnv(null)).toEqual({});
  });

  it("skips non-string values instead of coercing them", () => {
    expect(getLocalServerEnv(withServer({ command: "node", env: { OK: "1", BAD: 2 } }))).toEqual({
      OK: "1",
    });
  });
});

// ─────────────────────────────────────────────
// Runtime binding — `_meta["dev.appstrate/platform"]`
// ─────────────────────────────────────────────

describe("runtime binding (_meta dev.appstrate/platform)", () => {
  function runtimeBound(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const m = baseManifest({ _meta: { [PLATFORM_META_KEY]: {} }, ...overrides });
    delete m.auths;
    return m;
  }

  it("accepts the key on an unauthenticated remote integration", () => {
    expect(errorPaths(runtimeBound())).toEqual([]);
  });

  it("refuses an integration that declares auths", () => {
    const m = baseManifest({ _meta: { [PLATFORM_META_KEY]: {} } });
    expect(errorPaths(m)).toContain("auths");
  });

  it("refuses a source other than remote", () => {
    expect(errorPaths(runtimeBound({ source: { kind: "none" } }))).toContain("source.kind");
  });

  it("isRuntimeBoundIntegration reads the key and nothing else", () => {
    expect(isRuntimeBoundIntegration(runtimeBound())).toBe(true);
    expect(isRuntimeBoundIntegration(baseManifest())).toBe(false);
    expect(isRuntimeBoundIntegration(baseManifest({ _meta: { "dev.appstrate/api": {} } }))).toBe(
      false,
    );
    expect(isRuntimeBoundIntegration(null)).toBe(false);
    expect(isRuntimeBoundIntegration({ _meta: "x" })).toBe(false);
    // AFPS §10.1: a `_meta` value is a JSON object.
    expect(
      isRuntimeBoundIntegration(baseManifest({ _meta: { "dev.appstrate/platform": null } })),
    ).toBe(false);
    expect(
      isRuntimeBoundIntegration(baseManifest({ _meta: { "dev.appstrate/platform": [] } })),
    ).toBe(false);
  });

  it("findRuntimeBinding reports the key for the write path", () => {
    expect(findRuntimeBinding(runtimeBound())).toEqual([
      {
        path: ["_meta", PLATFORM_META_KEY],
        message: `_meta["${PLATFORM_META_KEY}"] is reserved for system packages`,
      },
    ]);
    expect(findRuntimeBinding(baseManifest())).toEqual([]);
  });
});

describe("findWorkspaceMountCollisions", () => {
  const withMount = (mount: unknown, files: Record<string, unknown> = {}) => ({
    name: "@acme/tool",
    source: { kind: "local" },
    auths: { main: { type: "api_key", delivery: { files } } },
    _meta: { "dev.appstrate/workspace": { mount, access: "rw" } },
  });

  it("refuses a mount over one of the manifest's own credential files, naming both", () => {
    const issues = findWorkspaceMountCollisions(
      withMount("/srv/acme", { "/srv/acme/token": { value: "{$credential.token}" } }),
    );
    expect(issues).toEqual([
      {
        path: ["_meta", "dev.appstrate/workspace", "mount"],
        message: expect.stringContaining('workspace mount "/srv/acme" overlaps "/srv/acme/token"'),
      },
    ]);
  });

  it("refuses a mount over a path the sidecar writes or a system path", () => {
    for (const mount of ["/tmp", "/bundle", "/run/secrets", "/home/runner", "/opt"]) {
      expect(findWorkspaceMountCollisions(withMount(mount)), mount).toHaveLength(1);
    }
  });

  it("finds nothing for a clear mount, no mount, or a declaration the schema refuses", () => {
    expect(
      findWorkspaceMountCollisions(withMount("/workspace", { "/srv/k": { value: "x" } })),
    ).toEqual([]);
    expect(findWorkspaceMountCollisions({ name: "@acme/tool" })).toEqual([]);
    expect(findWorkspaceMountCollisions(withMount("relative"))).toEqual([]);
    expect(findWorkspaceMountCollisions(null)).toEqual([]);
  });
});

describe("providesWorkspace / isPartOfRun", () => {
  const workspace = { mount: "/workspace", access: "rw" };
  const sandbox = (meta: Record<string, unknown> = {}) =>
    ({
      name: "@acme/box",
      source: { kind: "local" },
      _meta: {
        "dev.appstrate/workspace": workspace,
        "dev.appstrate/runner": { sized: true },
        ...meta,
      },
    }) as Record<string, unknown>;

  it("is true for a runner that mounts the workspace and takes the run's size", () => {
    expect(providesWorkspace(sandbox())).toBe(true);
    expect(isPartOfRun(sandbox())).toBe(true);
  });

  it("is false for a runner that only mounts the workspace to act on it", () => {
    const gitClient = { _meta: { "dev.appstrate/workspace": workspace } };
    expect(providesWorkspace(gitClient)).toBe(false);
    expect(isPartOfRun(gitClient)).toBe(false);
  });

  it("is false without the workspace mount or with a malformed runner declaration", () => {
    expect(providesWorkspace({ _meta: { "dev.appstrate/runner": { sized: true } } })).toBe(false);
    expect(providesWorkspace(sandbox({ "dev.appstrate/workspace": null }))).toBe(false);
    expect(providesWorkspace(sandbox({ "dev.appstrate/runner": { sized: "yes" } }))).toBe(false);
    expect(providesWorkspace(sandbox({ "dev.appstrate/runner": [] }))).toBe(false);
    expect(providesWorkspace(null)).toBe(false);
    expect(providesWorkspace({ _meta: "x" })).toBe(false);
  });

  it("is false for a workspace declaration the mount parser refuses", () => {
    for (const declaration of [
      true,
      "rw",
      [],
      { mount: "relative/dir", access: "rw" },
      { mount: "/proc/self", access: "rw" },
      { mount: "/workspace/../etc", access: "rw" },
      { mount: "/workspace", access: "write" },
      { mount: "", access: "rw" },
    ]) {
      expect(providesWorkspace(sandbox({ "dev.appstrate/workspace": declaration }))).toBe(false);
    }
    // The parser's default mount is a workspace.
    expect(providesWorkspace(sandbox({ "dev.appstrate/workspace": {} }))).toBe(true);
  });

  it("isPartOfRun also covers the integrations bound to the runtime", () => {
    expect(isPartOfRun(baseManifest({ _meta: { [PLATFORM_META_KEY]: {} } }))).toBe(true);
    expect(isPartOfRun(baseManifest())).toBe(false);
  });
});

describe("declaresSizedRunner / requestsProxyNetwork", () => {
  const withRunner = (runner: unknown) => baseManifest({ _meta: { [RUNNER_META_KEY]: runner } });

  it("reads sized: true and nothing else", () => {
    expect(declaresSizedRunner(withRunner({ sized: true }))).toBe(true);
    expect(declaresSizedRunner(withRunner({ sized: "yes" }))).toBe(false);
    expect(declaresSizedRunner(withRunner({}))).toBe(false);
    expect(declaresSizedRunner(withRunner([]))).toBe(false);
    expect(declaresSizedRunner(baseManifest())).toBe(false);
    expect(declaresSizedRunner(null)).toBe(false);
  });

  it("reads network: proxy and nothing else", () => {
    expect(requestsProxyNetwork(withRunner({ network: "proxy" }))).toBe(true);
    expect(requestsProxyNetwork(withRunner({ network: "host" }))).toBe(false);
    expect(requestsProxyNetwork(withRunner({ network: true }))).toBe(false);
    expect(requestsProxyNetwork(withRunner({ sized: true }))).toBe(false);
    expect(requestsProxyNetwork(withRunner(null))).toBe(false);
    expect(requestsProxyNetwork({ _meta: "x" })).toBe(false);
  });

  it("findRuntimeBinding refuses a network or a size request on the write path", () => {
    const reserved = (key: string) => ({
      path: ["_meta", RUNNER_META_KEY, key],
      message: `_meta["${RUNNER_META_KEY}"].${key} is reserved for system packages`,
    });
    expect(findRuntimeBinding(withRunner({ network: "proxy" }))).toEqual([reserved("network")]);
    // A value the runtime ignores is still refused: the key itself is reserved.
    expect(findRuntimeBinding(withRunner({ network: "host" }))).toEqual([reserved("network")]);
    expect(findRuntimeBinding(withRunner({ sized: true }))).toEqual([reserved("sized")]);
    expect(findRuntimeBinding(withRunner({ sized: false }))).toEqual([reserved("sized")]);
    expect(findRuntimeBinding(withRunner({ sized: true, network: "proxy" }))).toEqual([
      reserved("network"),
      reserved("sized"),
    ]);
    expect(findRuntimeBinding(withRunner({}))).toEqual([]);
  });
});

describe("source accessors", () => {
  const manifest = (source: unknown) => baseManifest({ source }) as unknown as IntegrationManifest;

  it.each<[unknown, ReturnType<typeof getIntegrationSourceKind>]>([
    [{ kind: "local" }, "local"],
    [{ kind: "none" }, "none"],
    [{ kind: "http" }, undefined],
    [undefined, undefined],
  ])("getIntegrationSourceKind(%j) is %p", (source, expected) => {
    expect(getIntegrationSourceKind(manifest(source))).toBe(expected);
  });

  const remote = (url: unknown, transport: unknown, kind = "remote") =>
    manifest({ kind, remote: { url, transport } });

  it.each<[string, IntegrationManifest, ReturnType<typeof getRemoteSource>]>([
    ["sse", remote("https://x/mcp", "sse"), { url: "https://x/mcp", transport: "sse" }],
    [
      "streamable-http",
      remote("https://x/mcp", "streamable-http"),
      { url: "https://x/mcp", transport: "streamable-http" },
    ],
    ["an unknown transport", remote("https://x/mcp", "ws"), null],
    ["a transport in another case", remote("https://x/mcp", "STREAMABLE-HTTP"), null],
    ["an empty transport", remote("https://x/mcp", ""), null],
    ["websocket", remote("https://x/mcp", "websocket"), null],
    ["a non-string url", remote(1, "sse"), null],
    ["a non-remote kind", remote("https://x/mcp", "sse", "local"), null],
  ])("getRemoteSource with %s", (_, source, expected) => {
    expect(getRemoteSource(source)).toEqual(expected);
  });
});

describe("selectsPlatformLog", () => {
  const entry = (tools?: string[] | "*") => [
    { id: PLATFORM_INTEGRATION_ID, ...(tools === undefined ? {} : { tools }) },
  ];

  it("is false when the platform integration is not declared", () => {
    expect(selectsPlatformLog([])).toBe(false);
    expect(selectsPlatformLog([{ id: "@acme/gmail" }])).toBe(false);
  });

  it("is true when the entry has no tools selection (it inherits default_tools)", () => {
    expect(selectsPlatformLog(entry())).toBe(true);
  });

  it("is true for the wildcard selection", () => {
    expect(selectsPlatformLog(entry("*"))).toBe(true);
  });

  it("is true when the selection names `log`", () => {
    expect(selectsPlatformLog(entry(["note", "log"]))).toBe(true);
  });

  it("is false when the selection does not name `log`", () => {
    expect(selectsPlatformLog(entry(["note", "pin"]))).toBe(false);
    expect(selectsPlatformLog(entry([]))).toBe(false);
  });
});

describe("getDeclaredLocalToolDefinitions / findInvalidLocalToolSchemas", () => {
  const withTools = (tools: unknown) =>
    baseManifest({ source: { kind: "local", server: { ...LOCAL_SOURCE.server, tools } } });
  const schema = { type: "object", properties: { q: { type: "string" } } };

  it("returns every entry as an upstream tool when all declare a schema", () => {
    const m = withTools([
      { name: "search", description: "Search", input_schema: schema },
      { name: "send", input_schema: { type: "object" } },
    ]);
    expect(getDeclaredLocalToolDefinitions(m)).toEqual([
      { name: "search", description: "Search", inputSchema: schema },
      { name: "send", inputSchema: { type: "object" } },
    ]);
    expect(getLocalServerTools(m)![0]!.input_schema).toEqual(schema);
  });

  it("is null unless every entry declares a schema, and for an empty or absent catalog", () => {
    expect(
      getDeclaredLocalToolDefinitions(
        withTools([{ name: "a", input_schema: schema }, { name: "b" }]),
      ),
    ).toBeNull();
    expect(getDeclaredLocalToolDefinitions(withTools([]))).toBeNull();
    expect(getDeclaredLocalToolDefinitions(baseManifest({ source: LOCAL_SOURCE }))).toBeNull();
    expect(getDeclaredLocalToolDefinitions(baseManifest())).toBeNull();
  });

  it("treats a schema that is not an object as undeclared, and the write rule names it", () => {
    const m = withTools([
      { name: "a", input_schema: "nope" },
      { name: "b", input_schema: [] },
    ]);
    expect(getDeclaredLocalToolDefinitions(m)).toBeNull();
    expect(getLocalServerTools(m)).toEqual([{ name: "a" }, { name: "b" }]);
    expect(findInvalidLocalToolSchemas(m).map((i) => i.path)).toEqual([
      ["source", "server", "tools", 0, "input_schema"],
      ["source", "server", "tools", 1, "input_schema"],
    ]);
    expect(findInvalidLocalToolSchemas(withTools([{ name: "a", input_schema: schema }]))).toEqual(
      [],
    );
  });

  it("refuses a catalog declaring schemas on some tools only, at build", () => {
    const partial = withTools([{ name: "a", input_schema: schema }, { name: "b" }]);
    expect(findPartlyDeclaredToolSchemas(partial)).toHaveLength(1);
    expect(findPartlyDeclaredToolSchemas(withTools([{ name: "a" }, { name: "b" }]))).toEqual([]);
    expect(
      findPartlyDeclaredToolSchemas(
        withTools([
          { name: "a", input_schema: schema },
          { name: "b", input_schema: schema },
        ]),
      ),
    ).toEqual([]);
    expect(findPartlyDeclaredToolSchemas(baseManifest())).toEqual([]);
  });
});

describe("platformOwnName", () => {
  it("gives one name for the two a transcript records, and leaves another integration's whole", () => {
    expect(platformToolName("start_run")).toBe("appstrate_platform__start_run");
    for (const name of ["start_run", platformToolName("start_run")]) {
      expect(platformOwnName(name)).toBe("start_run");
    }
    for (const name of ["acme_crm__start_run", "x__appstrate_platform__start_run"]) {
      expect(platformOwnName(name)).toBe(name);
    }
  });
});
