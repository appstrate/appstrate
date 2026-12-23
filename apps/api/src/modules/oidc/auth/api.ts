// SPDX-License-Identifier: Apache-2.0

/**
 * Typed accessor for the Better Auth singleton's oauth-provider + jwt
 * endpoints. Better Auth does not export a public type for `auth.api`, so
 * the `as unknown as` cast lives here — localized, explicit about the
 * surface this module actually calls (4 methods), and easy to update if
 * Better Auth changes its shape.
 *
 * Consumers (`plugins.ts`, `routes.ts`) import `getOidcAuthApi()` and stay
 * strict on their own types — no ad-hoc casts elsewhere in the module.
 */

import type * as jose from "jose";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { getAuth } from "@appstrate/db/auth";

interface SignInEmailArgs {
  body: { email: string; password: string; rememberMe?: boolean };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface SignUpEmailArgs {
  body: { email: string; password: string; name: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface OAuth2ConsentArgs {
  body: { accept: boolean; scope?: string; oauth_query?: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface SignInMagicLinkArgs {
  body: {
    email: string;
    callbackURL?: string;
    newUserCallbackURL?: string;
    errorCallbackURL?: string;
    name?: string;
  };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface RequestPasswordResetArgs {
  body: { email: string; redirectTo?: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface ResetPasswordArgs {
  body: { newPassword: string; token: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface DiscoveryArgs {
  headers: Headers;
}

interface JwksArgs {
  headers: Headers;
}

interface SignOutArgs {
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface DeviceApproveDenyArgs {
  body: { userCode: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

/**
 * `GET /device` — verify a user code and, when called with a session, CLAIM it
 * (associate the device code with the signed-in user). Better Auth 1.7 split
 * claim from approve: a device code must be claimed via this endpoint before
 * `/device/approve` or `/device/deny` will accept it (they reject an unclaimed
 * code with `DEVICE_CODE_NOT_CLAIMED`).
 */
interface DeviceVerifyArgs {
  query: { user_code: string };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

/**
 * Signature for Better Auth's JWT plugin `signJWT` endpoint. Accepts a raw
 * claims payload (merged with the plugin's defaults at sign time) plus
 * per-call overrideOptions. Returns `{ token }` when called directly via
 * `api.signJWT(...)` (no HTTP round-trip — runs in-process through
 * `better-call`).
 */
interface SignJWTArgs {
  body: {
    payload: Record<string, unknown>;
    overrideOptions?: Record<string, unknown>;
  };
  headers: Headers;
  request?: Request;
  asResponse?: boolean;
}

interface OidcAuthApi {
  signInEmail(args: SignInEmailArgs): Promise<Response | unknown>;
  signUpEmail(args: SignUpEmailArgs): Promise<Response | unknown>;
  signInMagicLink(args: SignInMagicLinkArgs): Promise<Response | unknown>;
  requestPasswordReset(args: RequestPasswordResetArgs): Promise<Response | unknown>;
  resetPassword(args: ResetPasswordArgs): Promise<Response | unknown>;
  oauth2Consent(args: OAuth2ConsentArgs): Promise<Response | unknown>;
  signOut(args: SignOutArgs): Promise<Response | unknown>;
  getOpenIdConfig(args: DiscoveryArgs): Promise<unknown>;
  getOAuthServerConfig(args: DiscoveryArgs): Promise<unknown>;
  getJwks(args: JwksArgs): Promise<{ keys?: jose.JWK[] } | null>;
  deviceVerify(args: DeviceVerifyArgs): Promise<Response | unknown>;
  deviceApprove(args: DeviceApproveDenyArgs): Promise<Response | unknown>;
  deviceDeny(args: DeviceApproveDenyArgs): Promise<Response | unknown>;
  signJWT(args: SignJWTArgs): Promise<{ token: string } | Response | unknown>;
}

export function getOidcAuthApi(): OidcAuthApi {
  const auth = getAuth() as unknown as { api: OidcAuthApi };
  return auth.api;
}

/**
 * Whether `query` is an authorization request the provider validated and signed on its way to a
 * hosted page, whole and unexpired. Until this holds, its `redirect_uri` and `scope` are only what
 * the link says. Same check as the consent endpoint's own.
 */
export async function isSignedAuthorizationRequest(query: string): Promise<boolean> {
  const { $context } = getAuth() as unknown as { $context: Promise<{ secret: string }> };
  return verifyOAuthQueryParams(query, (await $context).secret);
}
