// SPDX-License-Identifier: Apache-2.0

import { ASSIGNABLE_ORG_ROLES } from "@appstrate/shared-types";

/**
 * 429 for the `/api/auth/oauth2/*` endpoints, which Better Auth's own limiter
 * guards (the budgets are the `rateLimit` block of `oauthProvider()` in
 * `auth/plugins.ts`); the mount restates its refusal (`oauthRateLimitResponse`)
 * as an RFC 6749 `{ error, error_description }` body, not ProblemDetail: OAuth
 * clients parse `{ error }`.
 */
const providerRateLimited = {
  description:
    "Too many requests — the per-IP limiter refused the call (`temporarily_unavailable`, RFC 6749 §4.1.2.1).",
  headers: {
    "Retry-After": {
      description: "Seconds until the current window resets.",
      schema: { type: "integer", minimum: 0 },
    },
  },
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["error", "error_description"],
        properties: {
          error: { type: "string", const: "temporarily_unavailable" },
          error_description: { type: "string" },
        },
      },
    },
  },
};

/** RFC 6749 §5.2 error body: Better Auth's (`/api/auth/*`) errors, not ProblemDetail. */
const oauthError = {
  "application/json": {
    schema: {
      type: "object",
      properties: { error: { type: "string" }, error_description: { type: "string" } },
    },
  },
} as const;

/** The device-activation pages answer every refusal with a rendered HTML page. */
const htmlPage = { "text/html": { schema: { type: "string" } } } as const;

/** What each form of the `/activate` pages posts. */
const deviceForm = (userCode: string) => ({
  required: true,
  content: {
    "application/x-www-form-urlencoded": {
      schema: {
        type: "object",
        required: ["user_code", "_csrf"],
        properties: {
          user_code: { type: "string", description: userCode },
          _csrf: { type: "string", description: "The token of the page's form." },
        },
      },
    },
  },
});

const url = { type: "string", format: "uri" } as const;
const strings = { type: "array", items: { type: "string" } } as const;

/** One document serves OpenID Connect Discovery 1.0 and RFC 8414, whose registries stay open. */
const discoveryDocument = (description: string) => ({
  description,
  content: {
    "application/json": {
      schema: {
        type: "object",
        additionalProperties: true,
        required: [
          "issuer",
          "authorization_endpoint",
          "token_endpoint",
          "jwks_uri",
          "response_types_supported",
          "grant_types_supported",
          "code_challenge_methods_supported",
          "scopes_supported",
        ],
        properties: {
          issuer: { ...url, description: "`${APP_URL}/api/auth`, the `iss` of every token." },
          authorization_endpoint: url,
          token_endpoint: url,
          jwks_uri: url,
          registration_endpoint: { ...url, description: "Dynamic registration (RFC 7591)." },
          introspection_endpoint: url,
          revocation_endpoint: url,
          userinfo_endpoint: url,
          end_session_endpoint: url,
          scopes_supported: strings,
          response_types_supported: strings,
          grant_types_supported: strings,
          code_challenge_methods_supported: strings,
          token_endpoint_auth_methods_supported: strings,
          client_id_metadata_document_supported: {
            type: "boolean",
            description: "A `client_id` may be the URL of a client metadata document.",
          },
          authorization_response_iss_parameter_supported: {
            type: "boolean",
            description: "The authorization response names its issuer (RFC 9207).",
          },
        },
      },
    },
  },
});
const openIdConfiguration = discoveryDocument("OpenID Configuration document.");
const authorizationServerMetadata = discoveryDocument("Authorization server metadata document.");

/** The mount converts a form body to JSON, so these CLI endpoints read either encoding. */
const formOrJson = (schema: Record<string, unknown>) => ({
  "application/x-www-form-urlencoded": { schema },
  "application/json": { schema },
});

const cliTokenBody = {
  type: "object",
  required: ["grant_type", "client_id"],
  properties: {
    grant_type: { type: "string", minLength: 1 },
    device_code: { type: "string" },
    refresh_token: { type: "string" },
    client_id: { type: "string", minLength: 1 },
  },
};

const cliRevokeBody = {
  type: "object",
  required: ["token", "client_id"],
  properties: {
    token: { type: "string", minLength: 1 },
    client_id: { type: "string", minLength: 1 },
  },
};

const clientListResponse = {
  type: "object",
  required: ["object", "data", "hasMore"],
  properties: {
    object: { type: "string", enum: ["list"] },
    data: {
      type: "array",
      items: { $ref: "#/components/schemas/OAuthClientObject" },
    },
    // The handler wraps via the canonical `listResponse()` helper, which
    // always emits `hasMore` (the list endpoint here is unpaginated, so it is
    // constant `false`, but the field is always present).
    hasMore: { type: "boolean" },
  },
};

const orgLevelClientRequest = {
  type: "object",
  required: ["level", "name", "redirectUris", "referencedOrgId"],
  properties: {
    level: { type: "string", enum: ["org"] },
    name: { type: "string", minLength: 1, maxLength: 200 },
    redirectUris: {
      type: "array",
      minItems: 1,
      items: { type: "string", format: "uri" },
    },
    postLogoutRedirectUris: {
      type: "array",
      items: { type: "string", format: "uri" },
      description: "URIs allowed for post-logout redirects (OIDC RP-Initiated Logout).",
    },
    scopes: { type: "array", items: { type: "string" } },
    referencedOrgId: { type: "string" },
    isFirstParty: { type: "boolean" },
    allowSignup: {
      type: "boolean",
      description:
        "When `true`, users signing in for the first time through this client are auto-joined to `referencedOrgId` with `signupRole`. When `false` (default), non-members are rejected. Only meaningful for org-level clients.",
    },
    signupSpaceAssignments: {
      type: "array",
      items: { $ref: "#/components/schemas/SpaceAssignment" },
      description:
        "Org-level only. Explicit space roles applied atomically on first signup. Guest requires at least one; admin requires an empty array. Omitted on update preserves existing assignments.",
    },
    signupRole: {
      type: "string",
      enum: [...ASSIGNABLE_ORG_ROLES],
      description:
        "Role assigned on auto-join. `owner` is deliberately excluded to prevent self-promotion via a misconfigured client. Defaults to `member`.",
    },
  },
  additionalProperties: false,
};

const spaceLevelClientRequest = {
  type: "object",
  required: ["level", "name", "redirectUris", "referencedSpaceId"],
  properties: {
    level: { type: "string", enum: ["space"] },
    name: { type: "string", minLength: 1, maxLength: 200 },
    redirectUris: {
      type: "array",
      minItems: 1,
      items: { type: "string", format: "uri" },
    },
    postLogoutRedirectUris: {
      type: "array",
      items: { type: "string", format: "uri" },
      description: "URIs allowed for post-logout redirects (OIDC RP-Initiated Logout).",
    },
    scopes: { type: "array", items: { type: "string" } },
    referencedSpaceId: { type: "string" },
    isFirstParty: { type: "boolean" },
    allowSignup: {
      type: "boolean",
      description:
        "When `true`, a person who signs in for the first time becomes an end-user of the space. When `false` (the default), a person who is not an end-user yet is refused with the OAuth error `access_denied`: create them first with `POST /api/end-users`.",
    },
  },
  additionalProperties: false,
};

// No `discriminator` here: OpenAPI's discriminator resolves mapping targets
// via `$ref`, so it is only meaningful when the `oneOf` branches are `$ref`s —
// with inline branch schemas (as here) linters flag it as unresolvable. The
// branches are already unambiguous without it: each declares a distinct
// single-value `level` enum (`["org"]` vs `["space"]`), so exactly one
// branch matches any given request body.
const createClientRequest = {
  oneOf: [orgLevelClientRequest, spaceLevelClientRequest],
};

const updateClientRequest = {
  type: "object",
  properties: {
    redirectUris: {
      type: "array",
      minItems: 1,
      items: { type: "string", format: "uri" },
    },
    postLogoutRedirectUris: {
      type: "array",
      items: { type: "string", format: "uri" },
      description: "URIs allowed for post-logout redirects (OIDC RP-Initiated Logout).",
    },
    scopes: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description:
        "OAuth scopes granted to this client. Must be a subset of `GET /api/oauth/scopes?level=` for the client's level. An access token already issued keeps its scopes until it expires, a refresh token holding a scope removed here is refused, and the next authorizations follow the new list, without a consent screen for a first-party client.",
    },
    disabled: { type: "boolean" },
    isFirstParty: { type: "boolean" },
    allowSignup: {
      type: "boolean",
      description:
        "Whether people without an account may sign up through this client. With an `org` client, whoever signs in without being a member also joins the organization with `signupRole`; with a `space` client, they become an end-user of the space. An `instance` client only creates the account.",
    },
    signupSpaceAssignments: {
      type: "array",
      items: { $ref: "#/components/schemas/SpaceAssignment" },
      description:
        "Org-level only. Explicit space roles applied atomically on first signup. Guest requires at least one; admin requires an empty array. Omitted on update preserves existing assignments.",
    },
    signupRole: {
      type: "string",
      enum: [...ASSIGNABLE_ORG_ROLES],
      description:
        "Org-level only. Role assigned on auto-join. `owner` forbidden. Rejected with 400 on instance/space clients.",
    },
  },
  additionalProperties: false,
};

const SPACE_SETTINGS_GATE_NOTE =
  "Requires `space-settings:write` in THIS space (preset `admin`) — a caller who is not in the space gets 403 `not_a_space_member`, or 404 when the space is `private`.";

const commonHeaders = {
  "Request-Id": { $ref: "#/components/headers/RequestId" },
  "Appstrate-Version": { $ref: "#/components/headers/AppstrateVersion" },
  RateLimit: { $ref: "#/components/headers/RateLimit" },
  "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
};

export const oidcPaths = {
  "/api/oauth/clients": {
    post: {
      operationId: "createOAuthClient",
      "x-appstrate-space": {
        kind: "resource",
        source: "body",
        parameter: "referencedSpaceId",
        level_parameter: "level",
        space_level: "space",
      },
      tags: ["OAuth Clients"],
      summary: "Register an OAuth client",
      description:
        "Register an OAuth 2.1 client. `clientSecret` is returned in this response only. Requires `oauth-clients:write`. Rate-limited to 10 requests/minute.\n\n- An `org` client signs in members of the organization. It needs Team SSO switched on (`dashboard_sso_enabled`), else `403`.\n- A `space` client signs in the end-users of one team space. A `referencedSpaceId` naming a personal space is refused.\n- `isFirstParty` skips the consent screen. Only an organization owner or admin may set it, else `403`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/IdempotencyKey" },
      ],
      requestBody: {
        required: true,
        content: { "application/json": { schema: createClientRequest } },
      },
      responses: {
        "201": {
          description: "OAuth client registered.",
          headers: {
            ...commonHeaders,
            "Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
          },
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OAuthClientWithSecret" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "The referenced space does not exist or is inaccessible.",
        },
        "409": {
          description:
            "`referencedSpaceId` names a personal space (`personal_space_takes_no_oauth_clients`), or a " +
            "request with the same `Idempotency-Key` is still running (`idempotency_in_progress`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "422": { $ref: "#/components/responses/IdempotencyConflict" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    get: {
      operationId: "listOAuthClients",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "List OAuth clients",
      description:
        "Every OAuth client of the organization: its `org` clients, and the `space` clients of its team spaces. A personal space holds none.",
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      responses: {
        "200": {
          description: "List of OAuth clients.",
          headers: commonHeaders,
          content: { "application/json": { schema: clientListResponse } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/oauth/clients/{clientId}": {
    get: {
      operationId: "getOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "Get OAuth client",
      description:
        "One OAuth client of the organization, without its secret, which is shown only at creation and rotation. A client of another organization is a `404`. Requires `oauth-clients:read`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "clientId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "OAuth client detail.",
          headers: commonHeaders,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OAuthClientObject" },
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Client not found.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    patch: {
      operationId: "updateOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "Update OAuth client",
      description:
        "Update the redirect URIs, post-logout redirect URIs, scopes, `disabled`, `isFirstParty`, `allowSignup` and, for an `org` client, the sign-up role and space assignments. An absent field is left unchanged. The name, the level and the pinned organization or space cannot change. Requires `oauth-clients:write`; setting `isFirstParty` also needs an organization owner or admin. An `org` client needs Team SSO switched on. Rate-limited to 10 requests/minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "clientId", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        required: true,
        content: { "application/json": { schema: updateClientRequest } },
      },
      responses: {
        "200": {
          description: "Client updated.",
          headers: commonHeaders,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OAuthClientObject" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Client not found.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    delete: {
      operationId: "deleteOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "Delete OAuth client",
      description:
        "Delete the client: applications that use it can no longer sign people in. Requires `oauth-clients:delete`. Allowed while Team SSO is off. Rate-limited to 10 requests/minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "clientId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": { description: "Client deleted." },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Client not found.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/oauth/scopes": {
    get: {
      operationId: "listOAuthScopes",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "List supported OAuth scopes",
      description:
        "The values a client's `scopes` may take, those of the enabled modules included. An `org` client may ask for every permission an API key can hold, except `oauth-clients:*` and `spaces:write`; a `space` client only for what an end-user can hold, except `llm-proxy:call`. A scope never grants more than the person's own role. Requires `oauth-clients:read`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        {
          name: "level",
          in: "query",
          required: false,
          description: "Only what a client of this level may ask for. Without it, every scope.",
          schema: { type: "string", enum: ["org", "space"] },
        },
      ],
      responses: {
        "200": {
          description: "List of supported OAuth scopes.",
          headers: commonHeaders,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: { type: "string" } },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/oauth/clients/{clientId}/rotate": {
    post: {
      operationId: "rotateOAuthClientSecret",
      "x-appstrate-space": { kind: "organization" },
      tags: ["OAuth Clients"],
      summary: "Rotate client secret",
      description:
        "Issue a new client secret, returned once. The previous secret stops working immediately. Requires `oauth-clients:write`, and Team SSO switched on for an `org` client. Rate-limited to 5 requests/minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "clientId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Client secret rotated.",
          headers: commonHeaders,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OAuthClientWithSecret" },
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Client not found.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },

  // ─── OAuth 2.1 / OIDC protocol endpoints ────────────────────────────────
  // Mounted by the `@better-auth/oauth-provider` + `jwt` plugins contributed
  // via `betterAuthPlugins()`. Documented here (rather than in a generated
  // plugin spec) so external integrators can discover the public surface
  // from `/api/docs` alone.

  "/api/auth/oauth2/authorize": {
    get: {
      operationId: "oauth2Authorize",
      "x-appstrate-space": { kind: "organization" },
      // Public OAuth 2.1 protocol endpoint — NOT protected by the platform's
      // global cookie/apikey scheme. `security: []` overrides the inherited
      // global requirement so tooling doesn't advertise a session/API-key
      // requirement on an endpoint any client reaches unauthenticated.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OAuth 2.1 authorization endpoint",
      description:
        "Authorization Code + PKCE entry point. Unauthenticated browsers are redirected to `/api/oauth/login` → `/api/oauth/consent` → back here on accept. Returns `302` to the client `redirect_uri` with `code` + `state`.",
      parameters: [
        { name: "client_id", in: "query", required: true, schema: { type: "string" } },
        {
          name: "redirect_uri",
          in: "query",
          required: true,
          schema: { type: "string", format: "uri" },
        },
        {
          name: "response_type",
          in: "query",
          required: true,
          schema: { type: "string", enum: ["code"] },
        },
        { name: "scope", in: "query", required: true, schema: { type: "string" } },
        { name: "state", in: "query", required: false, schema: { type: "string" } },
        { name: "code_challenge", in: "query", required: true, schema: { type: "string" } },
        {
          name: "code_challenge_method",
          in: "query",
          required: true,
          schema: { type: "string", enum: ["S256"] },
        },
        {
          name: "resource",
          in: "query",
          required: false,
          schema: { type: "string", format: "uri" },
          description: "RFC 8707 resource indicator.",
        },
      ],
      responses: {
        "200": {
          description:
            "HTML login/consent page when the browser is unauthenticated or consent is required.",
        },
        "302": {
          description:
            "Redirect to `redirect_uri` with `code`+`state`, or to the login/consent pages.",
        },
        "400": {
          description:
            "Answered in place, never redirected: the client cannot be resolved (`invalid_client` — unknown `client_id`, or a CIMD `client_id` URL the server's fetch policy refuses) or its `redirect_uri` does not match.",
          content: oauthError,
        },
        "429": providerRateLimited,
      },
    },
  },
  "/api/auth/oauth2/token": {
    post: {
      operationId: "oauth2Token",
      "x-appstrate-space": { kind: "organization" },
      // Public OAuth 2.1 protocol endpoint — client auth rides the request
      // body / Basic header, not the platform session. Override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OAuth 2.1 token endpoint",
      description:
        "Exchanges an authorization `code` (+ PKCE verifier) for an access + refresh token, or refreshes an existing token. Rate-limited to 20 requests/minute per IP. RFC 8707 `resource` required.",
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: {
              type: "object",
              required: ["grant_type", "client_id", "resource"],
              properties: {
                grant_type: { type: "string", enum: ["authorization_code", "refresh_token"] },
                client_id: { type: "string" },
                client_secret: { type: "string" },
                code: { type: "string" },
                code_verifier: { type: "string" },
                redirect_uri: { type: "string", format: "uri" },
                refresh_token: { type: "string" },
                resource: { type: "string", format: "uri" },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Token response.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["access_token", "token_type", "expires_in", "expires_at"],
                properties: {
                  access_token: {
                    type: "string",
                    description:
                      "ES256-signed JWT carrying `sub` and `actor_type`. An end-user token (space-level client) adds `end_user_id`, `space_id` and `org_id`; an organization-level client's token adds `org_id` and `org_role`.",
                  },
                  token_type: { type: "string", enum: ["Bearer"] },
                  expires_in: { type: "integer" },
                  // Absolute expiry the oauth-provider plugin emits alongside
                  // the relative `expires_in`.
                  expires_at: { type: "integer" },
                  refresh_token: { type: "string" },
                  id_token: {
                    type: "string",
                    description: "Present when `openid` scope is granted.",
                  },
                  scope: { type: "string" },
                },
              },
            },
          },
        },
        "400": {
          description: "`invalid_grant`, `invalid_request`, or RFC 8707 mismatch.",
          content: oauthError,
        },
        "401": {
          description: "Invalid client credentials (unknown client or secret mismatch).",
          content: oauthError,
        },
        "403": {
          description: "`access_denied` — realm guard, signup gate, or resource mismatch.",
          content: oauthError,
        },
        "429": providerRateLimited,
      },
    },
  },
  "/api/auth/oauth2/userinfo": {
    get: {
      operationId: "oauth2Userinfo",
      "x-appstrate-space": { kind: "organization" },
      // Authenticated by the OIDC access token (`Authorization: Bearer ey…`),
      // NOT the platform cookie/apikey scheme — override the global requirement.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OIDC UserInfo endpoint",
      description:
        "Returns claims for the end-user identified by the `Authorization: Bearer ey…` OIDC access token (JWT).",
      responses: {
        "200": { description: "UserInfo claims." },
        "401": {
          description: "Missing/invalid Bearer token.",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/oauth2/introspect": {
    post: {
      operationId: "oauth2Introspect",
      "x-appstrate-space": { kind: "organization" },
      // Public OAuth 2.0 protocol endpoint (RFC 7662) — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "RFC 7662 token introspection",
      description:
        "Whether a token is active, and its claims when it is. For a confidential client, which authenticates with HTTP Basic (its id and secret). A token that is expired, revoked or unknown answers `active: false` and nothing else.",
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: {
              type: "object",
              required: ["token"],
              properties: {
                token: { type: "string", description: "An access token or a refresh token." },
                token_type_hint: {
                  type: "string",
                  description: "`access_token` or `refresh_token`; any other value is ignored.",
                },
                client_id: {
                  type: "string",
                  description: "The id sent with HTTP Basic, when repeated here.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Introspection response.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["active"],
                // RFC 7662 §2.2: an active-token response echoes the token's
                // claims (sub, aud, iat, iss, sid, plus the platform's custom
                // org_id/space_id/actor_type/end_user_id/email/name/azp).
                // The claim set is open by spec, so document the common ones
                // and allow the rest rather than enumerating an evolving list.
                additionalProperties: true,
                properties: {
                  active: { type: "boolean" },
                  scope: { type: "string" },
                  client_id: { type: "string" },
                  exp: { type: "integer" },
                  sub: { type: "string" },
                },
              },
            },
          },
        },
        "400": {
          description:
            "`invalid_request`: the `token` is missing. `invalid_client`: the client sent its secret another way than HTTP Basic.",
          content: oauthError,
        },
        "401": {
          description: "`invalid_client`: the client's id or secret is missing or wrong.",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/oauth2/revoke": {
    post: {
      operationId: "oauth2Revoke",
      "x-appstrate-space": { kind: "organization" },
      // Public OAuth 2.0 protocol endpoint (RFC 7009) — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "RFC 7009 token revocation",
      description:
        "Revoke a token of the client that asks. A confidential client authenticates with HTTP Basic (its id and secret), a public client sends its `client_id` alone. An access token in JWT form cannot be revoked: it stays valid until it expires.",
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: {
              type: "object",
              required: ["token"],
              properties: {
                token: { type: "string", description: "An access token or a refresh token." },
                token_type_hint: {
                  type: "string",
                  description: "`access_token` or `refresh_token`; any other value is ignored.",
                },
                client_id: {
                  type: "string",
                  description:
                    "The client that asks. Required of a public client; a confidential one sends its id with HTTP Basic.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description:
            "Revoked, or the token was invalid: unknown, expired or already revoked (RFC 7009 §2.2). The two answers are identical and carry no body.",
        },
        "400": {
          description:
            "`invalid_request` — a missing token or malformed client authentication. `unsupported_token_type` — a JWT access token, which cannot be revoked server-side (RFC 7009 §2.2.1). `invalid_client` — an unknown `client_id`.",
          content: oauthError,
        },
        "401": {
          description: "`invalid_client` — missing or invalid client credentials.",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/jwks": {
    get: {
      operationId: "oauth2Jwks",
      "x-appstrate-space": { kind: "organization" },
      // Fully public — signing keys are meant to be fetched by anyone. Override.
      security: [],
      tags: ["OAuth Clients"],
      summary: "JWKS endpoint",
      description: "Public ES256 signing keys used to verify access tokens. Cacheable.",
      responses: {
        "200": {
          description: "JSON Web Key Set.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["keys"],
                properties: { keys: { type: "array", items: { type: "object" } } },
              },
            },
          },
        },
      },
    },
  },

  // ─── OIDC discovery (RFC-compliant, root-mounted) ───────────────────────

  "/.well-known/openid-configuration": {
    get: {
      operationId: "oidcDiscovery",
      "x-appstrate-space": { kind: "organization" },
      // Public discovery document — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OpenID Connect discovery document",
      description:
        "RFC-compliant discovery endpoint. Mounted at the HTTP origin root (NOT under `/api`) per OIDC Discovery 1.0 §4.",
      responses: { "200": openIdConfiguration },
    },
  },
  "/.well-known/oauth-authorization-server": {
    get: {
      operationId: "oauthServerMetadata",
      "x-appstrate-space": { kind: "organization" },
      // Public metadata document — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OAuth 2.0 Authorization Server Metadata (RFC 8414)",
      description:
        "The addresses and abilities of this instance's authorization server, for a client that configures itself. Served at the root of the origin, not under `/api`.",
      responses: { "200": authorizationServerMetadata },
    },
  },
  "/.well-known/openid-configuration/api/auth": {
    get: {
      operationId: "oidcDiscoveryPathInserted",
      "x-appstrate-space": { kind: "organization" },
      // Public discovery document — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OpenID Connect discovery document (RFC 8414 path-inserted)",
      description:
        "Same document as `/.well-known/openid-configuration`. The advertised issuer is `${APP_URL}/api/auth`, so RFC 8414 path-aware clients insert the issuer path after `.well-known` and request the discovery document here.",
      responses: { "200": openIdConfiguration },
    },
  },
  "/.well-known/oauth-authorization-server/api/auth": {
    get: {
      operationId: "oauthServerMetadataPathInserted",
      "x-appstrate-space": { kind: "organization" },
      // Public metadata document — override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "OAuth 2.0 Authorization Server Metadata (RFC 8414 path-inserted)",
      description:
        "Same document as `/.well-known/oauth-authorization-server`. The advertised issuer is `${APP_URL}/api/auth`, so RFC 8414 path-aware clients insert the issuer path after `.well-known` and request the metadata document here.",
      responses: { "200": authorizationServerMetadata },
    },
  },

  // ─── Logout ─────────────────────────────────────────────────────────────

  "/api/oauth/logout": {
    get: {
      operationId: "oauthLogout",
      "x-appstrate-space": { kind: "organization" },
      // Public RP-initiated logout — clears the session cookie if present, but
      // requires no prior platform auth. Override the global scheme.
      security: [],
      tags: ["OAuth Clients"],
      summary: "Clear session + RP-initiated logout redirect",
      description:
        "Clears the session cookie and, if `post_logout_redirect_uri` is one of the client's `postLogoutRedirectUris`, redirects there. Otherwise redirects to `/`: a `redirect_uris` entry is not a post-logout URI, and a client that registered itself (DCR, CIMD) is never redirected to.",
      parameters: [
        { name: "client_id", in: "query", required: false, schema: { type: "string" } },
        {
          name: "post_logout_redirect_uri",
          in: "query",
          required: false,
          schema: { type: "string", format: "uri" },
        },
      ],
      responses: {
        // The spec linter wants a 2XX on every operation.
        "200": { description: "Not typically returned — logout always redirects." },
        "302": { description: "Redirect to validated URI or `/`." },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/spaces/{id}/smtp-config": {
    get: {
      tags: ["Space Auth Config"],
      operationId: "getSpaceSmtpConfig",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      summary: "Get per-space SMTP configuration",
      description:
        "Returns the SMTP configuration for a space. Password is NEVER returned. Drives email features (verification, magic-link, reset-password) for OAuth clients with `level: space` scoped to this space. " +
        SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      responses: {
        "200": {
          description: "SMTP configuration",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SmtpConfigView" },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Malformed space id. Expected `spc_` followed by a canonical UUID.",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    put: {
      tags: ["Space Auth Config"],
      operationId: "upsertSpaceSmtpConfig",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      summary: "Upsert per-space SMTP configuration",
      description:
        "Creates or replaces the SMTP configuration for a space. The `pass` field is encrypted at rest and never returned in any response. " +
        SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["host", "port", "username", "pass", "from_address"],
              properties: {
                host: { type: "string", minLength: 1, maxLength: 253 },
                port: { type: "integer", minimum: 1, maximum: 65535 },
                username: { type: "string", minLength: 1, maxLength: 320 },
                pass: { type: "string", writeOnly: true, minLength: 1, maxLength: 1024 },
                from_address: { type: "string", format: "email" },
                from_name: {
                  type: "string",
                  maxLength: 200,
                  pattern: '^[^"\\r\\n]*$',
                  description:
                    "Rejects quotes and CRLF to prevent email-header injection at send time.",
                },
                secure_mode: { type: "string", enum: ["auto", "tls", "starttls", "none"] },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "SMTP configuration saved",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SmtpConfigView" },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Validation error (invalid host / SSRF block)",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    delete: {
      tags: ["Space Auth Config"],
      operationId: "deleteSpaceSmtpConfig",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      summary: "Delete per-space SMTP configuration",
      description: SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      responses: {
        "204": { description: "Deleted" },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Malformed space id. Expected `spc_` followed by a canonical UUID.",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/spaces/{id}/smtp-config/test": {
    post: {
      tags: ["Space Auth Config"],
      operationId: "testSpaceSmtpConfig",
      summary: "Send a test email using the stored per-space SMTP configuration",
      description:
        "Rate-limited. Uses the persisted config — upsert first, then test. SMTP server errors are surfaced verbatim so DKIM/SPF/auth issues reach the operator. " +
        SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["to"],
              properties: { to: { type: "string", format: "email" } },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Test email sent",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok", "message_id"],
                properties: {
                  ok: { type: "boolean" },
                  message_id: { type: "string" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
  },
  "/api/spaces/{id}/social-providers/{provider}": {
    get: {
      tags: ["Space Auth Config"],
      operationId: "getSpaceSocialProvider",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "provider",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["google", "github"] },
        },
      ],
      summary: "Get per-space social auth provider configuration",
      description:
        "Returns the stored OAuth App credentials for a given provider on this space. The client secret is NEVER returned. When absent, the provider's button is hidden on the tenant's login/register pages for `level: space` OAuth clients — no fallback to the instance env OAuth App. " +
        SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      responses: {
        "200": {
          description: "Social provider configuration",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SocialProviderView" },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Malformed space id. Expected `spc_` followed by a canonical UUID.",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    put: {
      tags: ["Space Auth Config"],
      operationId: "upsertSpaceSocialProvider",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "provider",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["google", "github"] },
        },
      ],
      summary: "Upsert per-space social auth provider configuration",
      description:
        "Creates or replaces the OAuth App credentials for a given provider on this space. The `client_secret` field is encrypted at rest and never returned in any response. " +
        SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["client_id", "client_secret"],
              properties: {
                client_id: { type: "string", minLength: 1, maxLength: 512 },
                client_secret: {
                  type: "string",
                  writeOnly: true,
                  minLength: 1,
                  maxLength: 2048,
                },
                scopes: {
                  type: "array",
                  description:
                    "Scopes a sign-in requests in addition to the provider's defaults (Google: `openid`, `email`, `profile`; GitHub: `read:user`, `user:email`).",
                  items: { type: "string", minLength: 1, maxLength: 128 },
                  maxItems: 32,
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Social provider configuration saved",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SocialProviderView" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    delete: {
      tags: ["Space Auth Config"],
      operationId: "deleteSpaceSocialProvider",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "provider",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["google", "github"] },
        },
      ],
      summary: "Delete per-space social auth provider configuration",
      description: SPACE_SETTINGS_GATE_NOTE,
      security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
      responses: {
        "204": { description: "Deleted" },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Malformed space id. Expected `spc_` followed by a canonical UUID.",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "Space or configuration not found",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/auth/device/code": {
    post: {
      tags: ["Device Authorization"],
      operationId: "deviceAuthorizationCode",
      "x-appstrate-space": { kind: "organization" },
      // Public device-authorization grant (RFC 8628) — the client is gated by
      // `validateClient`, not the platform session. Matches the sibling public
      // device-flow endpoints (`/cli/token`, `/cli/revoke`) which are also `[]`.
      security: [],
      summary: "Request a device + user code (RFC 8628 §3.2)",
      description:
        "Initiates a device-authorization grant. The CLI calls this first and receives a short `user_code` to display plus an opaque `device_code` to poll `/api/auth/cli/token` with. Accepts `application/x-www-form-urlencoded` (RFC 8628 §3.2, preferred) and `application/json`. Only a client registered with the device-code grant is accepted.",
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: {
              type: "object",
              required: ["client_id"],
              properties: {
                client_id: { type: "string", description: "Public client identifier." },
                scope: {
                  type: "string",
                  description: "Space-separated scopes. Defaults to the client's registered set.",
                },
              },
            },
          },
          "application/json": {
            schema: {
              type: "object",
              required: ["client_id"],
              properties: {
                client_id: { type: "string", description: "Public client identifier." },
                scope: {
                  type: "string",
                  description: "Space-separated scopes. Defaults to the client's registered set.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Device + user codes issued.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: [
                  "device_code",
                  "user_code",
                  "verification_uri",
                  "verification_uri_complete",
                  "expires_in",
                  "interval",
                ],
                properties: {
                  device_code: { type: "string" },
                  user_code: { type: "string" },
                  verification_uri: { type: "string", format: "uri" },
                  verification_uri_complete: { type: "string", format: "uri" },
                  expires_in: { type: "integer" },
                  interval: { type: "integer" },
                },
              },
            },
          },
        },
        "400": {
          description: "Invalid client or request.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  error: { type: "string", enum: ["invalid_client", "invalid_request"] },
                  error_description: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  },
  // ── CLI auth plugin endpoints ──────────────────────────
  // Mounted by `cliTokenPlugin()` via `betterAuthPlugins()` under
  // `/api/auth/cli/*`. Documented here so the public surface is discoverable
  // from `/api/docs`. Token/revoke use client_id auth; the session-management
  // endpoints require the dashboard session cookie.

  "/api/auth/cli/token": {
    post: {
      tags: ["Device Authorization"],
      operationId: "cliToken",
      "x-appstrate-space": { kind: "organization" },
      security: [],
      summary: "Exchange a device_code or refresh token for a CLI token pair",
      description:
        "Exchange a device_code (RFC 8628) OR a refresh token for a fresh JWT access token + rotating refresh token pair. Used by the `appstrate` CLI.",
      requestBody: {
        required: true,
        content: formOrJson(cliTokenBody),
      },
      responses: {
        "200": {
          description: "Token pair issued.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  access_token: { type: "string" },
                  refresh_token: { type: "string" },
                  token_type: { type: "string", enum: ["Bearer"] },
                  expires_in: { type: "integer" },
                  refresh_expires_in: { type: "integer" },
                  scope: { type: "string" },
                },
              },
            },
          },
        },
        "400": {
          description: "RFC 6749 / RFC 8628 error code.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  error: { type: "string" },
                  error_description: { type: "string" },
                },
              },
            },
          },
        },
        "401": {
          description:
            "`invalid_client` — unknown or disabled client, or one not registered for the CLI grant types.",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/cli/revoke": {
    post: {
      tags: ["Device Authorization"],
      operationId: "cliRevoke",
      "x-appstrate-space": { kind: "organization" },
      security: [],
      summary: "Revoke a CLI refresh token family",
      description:
        "Revoke a CLI refresh token's family. Idempotent. The answer is `{ revoked: true }` even when the token is unknown or belongs to another client (RFC 7009 §2.2), so it says nothing about a token's validity.",
      requestBody: {
        required: true,
        content: formOrJson(cliRevokeBody),
      },
      responses: {
        "200": {
          description: "Revocation acknowledged.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { revoked: { type: "boolean", enum: [true] } },
              },
            },
          },
        },
        "401": {
          description:
            "`invalid_client` — unknown or disabled client, or one not registered for the CLI grant types.",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/access-grants": {
    get: {
      tags: ["Access Grants"],
      operationId: "listMyAccessGrants",
      "x-appstrate-space": { kind: "organization" },
      summary: "List the caller's access grants",
      description:
        "Everything the caller has let act for them outside the browser: CLI sessions (one per device) and MCP client grants (one per client and MCP endpoint). Browser session only — an API key or an OAuth bearer cannot reach it. Most recent activity first.",
      security: [{ cookieAuth: [] }],
      responses: {
        "200": {
          description: "Grant list.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: { $ref: "#/components/schemas/AccessGrant" } },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "401": {
          description: "Authentication required (`unauthorized`).",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/access-grants/revoke": {
    post: {
      tags: ["Access Grants"],
      operationId: "revokeMyAccessGrant",
      "x-appstrate-space": { kind: "organization" },
      summary: "End one of the caller's access grants",
      description:
        "End one grant. A CLI session's refresh-token family is revoked. An MCP grant's tokens are deleted, its endpoint is taken out of the caller's consent to the client (reconnecting shows the consent screen again), and an access token already issued is refused from its next request. `revoked: false` when the id names no live grant of the caller — unknown, someone else's and already ended look the same, so an id cannot be probed. Browser session only.",
      security: [{ cookieAuth: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["id"],
              properties: { id: { type: "string", minLength: 1 } },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Revocation outcome.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["revoked"],
                properties: { revoked: { type: "boolean" } },
              },
            },
          },
        },
        "401": {
          description: "Authentication required (`unauthorized`).",
          content: oauthError,
        },
      },
    },
  },
  "/api/auth/access-grants/revoke-all": {
    post: {
      tags: ["Access Grants"],
      operationId: "revokeAllMyAccessGrants",
      "x-appstrate-space": { kind: "organization" },
      summary: "End every access grant of the caller",
      description:
        "End every CLI session and MCP client grant of the caller, as `revoke` does for one. Idempotent: an account with none returns `{ revoked_count: 0 }`. Browser session only.",
      security: [{ cookieAuth: [] }],
      responses: {
        "200": {
          description: "Bulk revocation outcome.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["revoked_count"],
                properties: { revoked_count: { type: "integer", minimum: 0 } },
              },
            },
          },
        },
        "401": {
          description: "Authentication required (`unauthorized`).",
          content: oauthError,
        },
      },
    },
  },
  "/activate": {
    get: {
      tags: ["Device Authorization"],
      operationId: "deviceActivateGet",
      "x-appstrate-space": { kind: "organization" },
      // The /activate pages read the session themselves and answer HTML, never a 401.
      security: [],
      summary: "User-facing verification page",
      description:
        "Server-rendered HTML page where the user types the short `user_code` shown by the CLI. When called with `?user_code=...` and a valid session, resolves to a consent panel; otherwise shows the entry form or redirects to `/auth/login` with a `returnTo` that preserves the code.",
      parameters: [
        {
          name: "user_code",
          in: "query",
          required: false,
          schema: {
            type: "string",
            // Mirrors the HTML form `pattern` in `pages/activate.ts` +
            // the generator's alphabet in `auth/plugins.ts::USER_CODE_ALPHABET`
            // (GitHub-style: no vowels, no visually-ambiguous pairs, no
            // digits). The server accepts either casing (it uppercases
            // before lookup) and the optional `-` inside `XXXX-XXXX` is
            // stripped. 8 or 9 chars lets us accept the dash-separated
            // display form AND the raw form in the same schema.
            pattern: "^[BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz-]{8,9}$",
          },
        },
      ],
      responses: {
        "200": { description: "HTML page rendered.", content: htmlPage },
        "302": { description: "Redirect to `/auth/login` when unauthenticated." },
        "400": {
          description: "Invalid code format (HTML error page).",
          content: htmlPage,
        },
        "404": {
          description: "Code not found or already used (HTML error page).",
          content: htmlPage,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    post: {
      tags: ["Device Authorization"],
      operationId: "deviceActivateSubmit",
      "x-appstrate-space": { kind: "organization" },
      security: [],
      summary: "Submit the code typed on the verification page",
      description:
        "Receives the form of the page, puts the code in its canonical form (capitals, no dash) and redirects to the page that asks for confirmation. It approves nothing.",
      requestBody: deviceForm("The code typed on the page, with or without its dash."),
      responses: {
        "303": { description: "Redirect to `GET /activate?user_code=...`." },
        "400": {
          description: "Empty user_code (HTML error page).",
          content: htmlPage,
        },
        "403": {
          description: "CSRF check failed (HTML error page).",
          content: htmlPage,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/activate/approve": {
    post: {
      tags: ["Device Authorization"],
      operationId: "deviceActivateApprove",
      "x-appstrate-space": { kind: "organization" },
      security: [],
      summary: "Approve a pending device authorization",
      requestBody: deviceForm("The code the page was confirming."),
      description:
        "Receives the confirmation form and lets the device sign in as the person whose session sends it. An account that may not use the client that asked (an end user on a dashboard client, for example) is refused with the `400` page.",
      responses: {
        "200": { description: "Approved: the success page.", content: htmlPage },
        "303": { description: "Redirect to `/activate` when no `user_code` was sent." },
        "400": {
          description:
            "Approval failed: no session, a code that expired or was already used, or an account that may not use this client (HTML error page).",
          content: htmlPage,
        },
        "403": {
          description: "CSRF check failed (HTML error page).",
          content: htmlPage,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/activate/deny": {
    post: {
      tags: ["Device Authorization"],
      operationId: "deviceActivateDeny",
      "x-appstrate-space": { kind: "organization" },
      security: [],
      summary: "Deny a pending device authorization",
      description:
        "Receives the confirmation form and refuses the sign-in: the waiting device is told `access_denied`. The refusal page is shown even when the code is unknown or already used.",
      requestBody: deviceForm("The code the page was confirming."),
      responses: {
        "200": { description: "Denied: the refusal page.", content: htmlPage },
        "303": { description: "Redirect to `/activate` when no `user_code` was sent." },
        "403": {
          description: "CSRF check failed (HTML error page).",
          content: htmlPage,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },

  // ── Admin oversight ────────────────────────────────────────────────────────

  "/api/orgs/{orgId}/access-grants": {
    get: {
      tags: ["Access Grants"],
      operationId: "listOrgAccessGrants",
      "x-appstrate-space": { kind: "organization" },
      summary: "List the access grants reaching an organization (admin)",
      description:
        "Every grant that reaches `orgId`: the CLI sessions of its current members, and the MCP client grants bound to its MCP endpoint or to one of its spaces' endpoints. Each row names its holder. A CLI session acts in every organization of its owner, so `revocable` is `false` for one whose owner also belongs to another organization. Requires `access-grants:read` (owner/admin).",
      parameters: [{ name: "orgId", in: "path", required: true, schema: { type: "string" } }],
      responses: {
        "200": {
          description: "Grants reaching the organization.",
          headers: commonHeaders,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: { $ref: "#/components/schemas/OrgAccessGrant" } },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: "Caller lacks `access-grants:read` in the organization.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },

  "/api/orgs/{orgId}/access-grants/{grantId}": {
    delete: {
      tags: ["Access Grants"],
      operationId: "revokeOrgAccessGrant",
      "x-appstrate-space": { kind: "organization" },
      summary: "End an access grant reaching an organization (admin)",
      description:
        "End a member's CLI session (reason `org_admin_revoked`) or an MCP client grant bound to this organization, with the same effect as the holder ending it themselves. 404 when the id names no grant this organization can see, or a CLI session whose owner also belongs to another organization — the cases are not told apart, so membership outside the organization cannot be probed. Requires `access-grants:delete` (owner/admin).",
      parameters: [
        { name: "orgId", in: "path", required: true, schema: { type: "string" } },
        { name: "grantId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": { description: "Ended." },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: "Caller lacks `access-grants:delete` in the organization.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No grant of this organization under that id, or one this admin may not end.",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
};
