// SPDX-License-Identifier: Apache-2.0

/**
 * Shared bearer-only auth gate for the public proxy surfaces (LLM proxy +
 * credential proxy). Both accept headless API keys (`api_key`) and
 * device-flow / dashboard OIDC JWTs (`oauth2-instance`, `oauth2-dashboard`);
 * the credential proxy also accepts an end-user's (`oauth2-end-user`), which
 * reaches that end-user's own connections. Both reject cookie sessions
 * (`session`) plus any unknown strategy id. Cookie sessions are refused
 * because the drive-by CSRF threat model doesn't fit endpoints that reach
 * third-party providers / mint per-call usage on behalf of a logged-in user.
 */

import { forbidden } from "./errors.ts";

/**
 * Auth methods accepted by the bearer-only proxy surfaces. The value is the
 * `c.get("authMethod")` string set by the auth pipeline.
 *
 * This IS a hard-coded allowlist, and its `oauth2-*` entries are strategy ids
 * owned by the `oidc` module — core names
 * them explicitly because an allowlist that any loaded module could widen would
 * not be a security boundary. Adding a bearer strategy here is therefore a
 * deliberate core change, not a module capability. The bearer of a run or a
 * message is not in it: a loop reaches a provider through its own model and the
 * integrations its agent holds, never through these surfaces.
 */
const MEMBER_BEARERS = ["api_key", "oauth2-instance", "oauth2-dashboard"];

const ACCEPTED_AUTH_METHODS = {
  "Credential proxy": new Set([...MEMBER_BEARERS, "oauth2-end-user"]),
  "LLM proxy": new Set(MEMBER_BEARERS),
} satisfies Record<string, ReadonlySet<string>>;

export type BearerOnlySurface = keyof typeof ACCEPTED_AUTH_METHODS;

export function isBearerOnlyMethod(
  authMethod: string | undefined,
  surface: BearerOnlySurface,
): boolean {
  return authMethod !== undefined && ACCEPTED_AUTH_METHODS[surface].has(authMethod);
}

/** Throw `forbidden(...)` unless {@link isBearerOnlyMethod} holds. */
export function assertBearerOnly(authMethod: string | undefined, surface: BearerOnlySurface): void {
  if (!isBearerOnlyMethod(authMethod, surface)) {
    throw forbidden(
      `${surface} does not accept auth method "${authMethod}" (cookie sessions and unknown strategies rejected)`,
    );
  }
}
