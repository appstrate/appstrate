// SPDX-License-Identifier: Apache-2.0

/**
 * Endpoints that exist in code by design and are left out of the OpenAPI spec, as `METHOD path`.
 * `verify-openapi.ts` accepts them (and fails on one the code no longer has); `verify-docs.ts`
 * lets a document name them.
 */
export const CODE_TO_SPEC_ALLOWLIST = new Set<string>([
  // OIDC HTML pages — server-rendered CSRF-hardened forms (Post-Redirect-Get),
  // not API endpoints. Convention across all OIDC implementations.
  "GET /api/oauth/login",
  "POST /api/oauth/login",
  "GET /api/oauth/register",
  "POST /api/oauth/register",
  "GET /api/oauth/consent",
  "POST /api/oauth/consent",
  "GET /api/oauth/forgot-password",
  "POST /api/oauth/forgot-password",
  "GET /api/oauth/reset-password",
  "POST /api/oauth/reset-password",
  "GET /api/oauth/magic-link",
  "POST /api/oauth/magic-link",
  "GET /api/oauth/magic-link/confirm",
  "POST /api/oauth/magic-link/confirm",
  // NB: /api/oauth/logout is intentionally absent — it is a GET-only redirect
  // documented in the spec (oidc/openapi/paths.ts), so it is not an orphan, and
  // there is no POST route. An allowlist entry for either verb would be dead.
  "GET /api/oauth/assets/social-sign-in.js",
  "GET /api/oauth/assets/login-expiry.js",
  // OIDC device-flow activation pages — server-rendered HTML.
  "GET /activate",
  "POST /activate",
  "POST /activate/approve",
  "POST /activate/deny",
  // SPA fallback + unknown-API guard registered directly in index.ts.
  "GET /api/*",
  "POST /api/*",
  "PUT /api/*",
  "PATCH /api/*",
  "DELETE /api/*",
  "GET /*",
  // Dev-time docs page served as plain text, not part of the JSON API.
  "GET /llms.txt",
  // Cookie-less HTML file preview — serves untrusted agent HTML (text/html)
  // from a hardened, session-less route OUTSIDE /api, authorized by a signed
  // token in the URL. Not a JSON API endpoint; intentionally undocumented in the
  // OpenAPI surface (no typed client, no SDK consumer).
  "GET /preview/files/{id}",
  // MCP per-org endpoint method-not-allowed catch-all: `app.all(MCP_PATH, …)`
  // throws 405 for every verb other than the documented POST + GET channels.
  // These three are the catch-all, not real endpoints.
  "PUT /api/mcp/o/{org}",
  "PATCH /api/mcp/o/{org}",
  "DELETE /api/mcp/o/{org}",
  "PUT /api/mcp/o/{org}/s/{space}",
  "PATCH /api/mcp/o/{org}/s/{space}",
  "DELETE /api/mcp/o/{org}/s/{space}",
  // The run MCP server's catch-all: the spec documents POST
  // and GET (whose only answer is 405), and `router.all(…)` throws 405 for
  // every verb but POST.
  "PUT /api/runs/{id}/mcp",
  "PATCH /api/runs/{id}/mcp",
  "DELETE /api/runs/{id}/mcp",
]);
