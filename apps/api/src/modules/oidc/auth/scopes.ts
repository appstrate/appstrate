// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical scope vocabulary for the OIDC module: one catalogue per kind of client.
 *
 * Core owns both permission lists (`lib/permissions.ts`): a client acting for a member draws on
 * what an API key can hold, one acting for an end-user on what an end-user can hold. Each catalogue
 * is its list less what no token of that kind can use, or must not be given. No translation layer:
 * the scope `agents:run` grants the `agents:run` permission verbatim.
 *
 * Kept free of Better Auth / oauth-provider / jose, so the hot-path
 * `scopesToPermissions` in `claims.ts` does not pull them in to filter scopes.
 */

import { MCP_SCOPES } from "../../../lib/audiences.ts";
import { getApiKeyAllowedScopes, getEndUserAllowedScopes } from "../../../lib/permissions.ts";
import type { OAuthClientLevel } from "../services/oauth-admin.ts";

/**
 * OIDC protocol scopes that grant no Appstrate permission. Required by the
 * oauth-provider plugin (`openid`/`profile`/`email`) and by every standard
 * OIDC client library. `offline_access` gates refresh-token issuance.
 */
export const OIDC_IDENTITY_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/** O(1) membership check on identity scopes — avoids re-materializing a Set per call. */
export const OIDC_IDENTITY_SCOPE_SET: ReadonlySet<string> = new Set(OIDC_IDENTITY_SCOPES);

/** What an API key can hold and a client acting for a member may not request. */
function withheldFromMemberClients(scope: string): boolean {
  // A client writing client registrations could widen its own scopes, or switch its consent screen off.
  if (scope.startsWith("oauth-clients:")) return true;
  // Its routes take the person's own credential only (`isUserPrincipal`), never a delegate's.
  return scope === "spaces:write";
}

/**
 * What an end-user's access token can hold: what an end-user can, less the LLM proxy, which takes
 * no such token (`lib/bearer-only.ts`). An API key acting for that end-user keeps it.
 */
export function getEndUserTokenScopes(): ReadonlySet<string> {
  return new Set([...getEndUserAllowedScopes()].filter((scope) => scope !== "llm-proxy:call"));
}

/**
 * The scopes a client at `level` may register. A space-level client only mints `end_user` tokens,
 * so it takes what those can carry (exactly what `scopesToPermissions(…, "end_user")` keeps):
 * a wider scope registered there would be dropped at every mint without a word.
 *
 * Every catalogue here is a function, not a bare const, so callers see the live set after modules
 * have contributed.
 */
export function getClientScopes(level: OAuthClientLevel): readonly string[] {
  if (level === "space") return [...OIDC_IDENTITY_SCOPES, ...getEndUserTokenScopes()];
  const memberScopes = [...getApiKeyAllowedScopes()].filter((s) => !withheldFromMemberClients(s));
  return [...OIDC_IDENTITY_SCOPES, ...memberScopes];
}

/**
 * Every scope some client may register, which discovery advertises (`scopes_supported`, through
 * `oauthProvider({ scopes })` at boot). Never what a given client may: that is
 * {@link getClientScopes}. Requesting a scope grants nothing by itself: a member's token is capped
 * by their live role (`scopesToPermissions`).
 */
export function getAppstrateScopes(): readonly string[] {
  return [...new Set([...getClientScopes("org"), ...getClientScopes("space")])];
}

/**
 * Scope ceiling for self-service (DCR / CIMD) clients: the identity scopes, and the MCP ones while
 * the `mcp` module is loaded. Named, never derived from what a module grants to end-users: anyone
 * registers such a client.
 */
export function getSelfServiceScopes(): string[] {
  const served = new Set(getAppstrateScopes());
  return [...OIDC_IDENTITY_SCOPES, ...MCP_SCOPES.filter((scope) => served.has(scope))];
}
