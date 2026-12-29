// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical scope vocabulary for the OIDC module.
 *
 * Core owns both permission lists (`lib/permissions.ts`): what an API key can hold is what a client
 * acting for a member can request, and what an end-user can hold is one list whether a key or a
 * token acts for them. No translation layer: the scope `agents:run` grants the `agents:run`
 * permission verbatim.
 *
 * Kept free of Better Auth / oauth-provider / jose, so the hot-path
 * `scopesToPermissions` in `claims.ts` does not pull them in to filter scopes.
 */

import { getModuleEndUserAllowedScopes } from "@appstrate/core/permissions";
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

/**
 * The one permission an API key can hold and no client can request: a client writing client
 * registrations could widen its own scopes, or switch its consent screen off.
 */
const isClientRegistryScope = (scope: string) => scope.startsWith("oauth-clients:");

/**
 * Scope ceiling for self-service (DCR / CIMD) clients: identity scopes plus
 * every module end-user-grantable scope. Evaluated per call, fresh array.
 */
export function getSelfServiceScopes(): string[] {
  return [...OIDC_IDENTITY_SCOPES, ...getModuleEndUserAllowedScopes()];
}

/**
 * Full scope vocabulary served by the OIDC module: identity scopes, then what an end-user can hold,
 * then the rest of what an API key can hold. Requesting one grants nothing by itself: a member's
 * token is capped by their live role (`scopesToPermissions`).
 *
 * Called at boot by `oauthProvider({ scopes })` (so discovery
 * `scopes_supported` advertises the vocabulary), at request time by
 * `GET /api/oauth/scopes`, and on every client (re)registration by
 * `assertValidScopes`. Kept as a function (not a bare const) so callers see
 * the live set after modules have contributed.
 */
export function getAppstrateScopes(): readonly string[] {
  const memberScopes = [...getApiKeyAllowedScopes()].filter((s) => !isClientRegistryScope(s));
  return [...new Set([...OIDC_IDENTITY_SCOPES, ...getEndUserAllowedScopes(), ...memberScopes])];
}

/**
 * The scopes a client at `level` may register. A space-level client only mints `end_user` tokens,
 * so it takes what those can carry (exactly what `scopesToPermissions(…, "end_user")` keeps):
 * a wider scope registered there would be dropped at every mint without a word.
 */
export function getClientScopes(level: OAuthClientLevel): readonly string[] {
  if (level === "space") return [...OIDC_IDENTITY_SCOPES, ...getEndUserAllowedScopes()];
  return getAppstrateScopes();
}
