// SPDX-License-Identifier: Apache-2.0

/**
 * Shared bearer-only auth gate for the public proxy surfaces (LLM proxy +
 * credential proxy). Both accept the same three bearer auth methods —
 * headless API keys (`api_key`) and device-flow / dashboard OIDC JWTs
 * (`oauth2-instance`, `oauth2-dashboard`) — and reject cookie sessions
 * (`session`) plus any unknown strategy id. Cookie sessions are refused
 * because the drive-by CSRF threat model doesn't fit endpoints that reach
 * third-party providers / mint per-call usage on behalf of a logged-in user.
 */

import { forbidden } from "./errors.ts";

/**
 * Auth methods accepted by the bearer-only proxy surfaces. The value is the
 * `c.get("authMethod")` string set by the auth pipeline.
 *
 * This IS a hard-coded allowlist, and two of its entries (`oauth2-instance`,
 * `oauth2-dashboard`) are strategy ids owned by the `oidc` module — core names
 * them explicitly because an allowlist that any loaded module could widen would
 * not be a security boundary. Adding a bearer strategy here is therefore a
 * deliberate core change, not a module capability. The bearer of a run or a
 * message is not in it: a loop reaches a provider through its own model and the
 * integrations its agent holds, never through these surfaces.
 */
const ACCEPTED_AUTH_METHODS: ReadonlySet<string> = new Set([
  "api_key",
  "oauth2-instance",
  "oauth2-dashboard",
]);

export type BearerOnlySurface = "Credential proxy" | "LLM proxy";

export function isBearerOnlyMethod(authMethod: string | undefined): boolean {
  return authMethod !== undefined && ACCEPTED_AUTH_METHODS.has(authMethod);
}

/** Throw `forbidden(...)` unless {@link isBearerOnlyMethod} holds. */
export function assertBearerOnly(authMethod: string | undefined, surface: BearerOnlySurface): void {
  if (!isBearerOnlyMethod(authMethod)) {
    throw forbidden(
      `${surface} does not accept auth method "${authMethod}" (cookie sessions and unknown strategies rejected)`,
    );
  }
}
