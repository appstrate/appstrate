// SPDX-License-Identifier: Apache-2.0

/**
 * Authoritative pending-client binding for the server-driven signup paths.
 *
 * `POST /api/oauth/register` and the magic-link request call Better Auth
 * in-process with the request's headers. The realm resolver and the signup
 * guard, which run inside Better Auth with nothing but those headers, then
 * read which OAuth client the signup serves from them. This module writes
 * that answer into the forwarded headers (`headersWithAuthoritativePendingClient`)
 * and reads it back (`readPendingClientCookieFromHeaders`, honoured only
 * behind `hasAuthoritativePendingClient`).
 *
 * The binding travels as a signed `oidc_pending_client` entry of the
 * forwarded `Cookie` header, never as a cookie set on the browser: a value
 * the browser holds is one it can withhold or a second tab can overwrite
 * (CRIT-15). The other legs read their own server-side authority instead —
 * the OAuth `state` for the social callback and the social credential
 * override, the single-use token binding for magic-link verify
 * (`services/oauth-transaction-binding.ts`). A browser that still sends an
 * `oidc_pending_client` cookie has it replaced on the in-process paths and
 * ignored everywhere else.
 *
 * Security:
 *   - Signed under the auth keyring, so a caller cannot forge a `clientId`.
 *   - Marked by a per-process proof header, so a signed value replayed from
 *     the browser is not mistaken for one the server wrote.
 *   - Expires after 10 minutes, past which a captured value is inert.
 */

import { signKeyringToken, verifyKeyringToken } from "@appstrate/afps-shared/signed-token";
import { authKeyring } from "../../../lib/auth-secrets.ts";

const COOKIE_NAME = "oidc_pending_client";
const BINDING_MAX_AGE = 10 * 60; // 10 minutes
const PENDING_CLIENT_TOKEN_DOMAIN = "oidc-pending-client.v1.";

/**
 * Read + verify the `oidc_pending_client` entry of a `Cookie` header. Returns
 * the decoded `clientId` on success, `null` on any failure (missing, expired,
 * bad sig). Callers honour it only behind `hasAuthoritativePendingClient`.
 */
export function readPendingClientCookieFromHeaders(headers: Headers | null): string | null {
  if (!headers) return null;
  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return null;
  const raw = parseCookieHeader(cookieHeader, COOKIE_NAME);
  return raw ? parseAndVerify(raw) : null;
}

/** Mark of headers minted by `headersWithAuthoritativePendingClient`: a per-process secret. */
export const AUTHORITATIVE_PENDING_CLIENT_HEADER = "x-appstrate-pending-client-authority";
const AUTHORITY_PROOF = crypto.randomUUID();

export function hasAuthoritativePendingClient(headers: Headers | null): boolean {
  return headers?.get(AUTHORITATIVE_PENDING_CLIENT_HEADER) === AUTHORITY_PROOF;
}

/** The signed value `headersWithAuthoritativePendingClient` writes. */
function buildSignedPendingClientValue(clientId: string): string {
  const exp = Math.floor(Date.now() / 1000) + BINDING_MAX_AGE;
  return signKeyringToken(PENDING_CLIENT_TOKEN_DOMAIN, { clientId, exp }, authKeyring());
}

/**
 * Return a clone of `source` whose `Cookie` header carries an authoritative
 * `oidc_pending_client` binding for `clientId`, replacing any value the browser
 * sent.
 *
 * WHY (CRIT-15): on the server-driven signup paths (`POST /api/oauth/register`,
 * magic-link request) the platform calls Better Auth in-process and forwards
 * `c.req.raw.headers`. The realm resolver + signup guard then read the pending
 * client from THOSE headers. If they read the raw browser cookie, the caller —
 * who fully controls their own request — can simply STRIP or overwrite the
 * cookie (or race a second tab that clobbers the single global cookie) so the
 * resolver sees "no pending client" and mints a full `platform`-realm user for
 * what is really a space (`end_user:<spaceId>`) flow. That user then
 * passes `requirePlatformRealm` on every platform route.
 *
 * By re-deriving the binding from the `client_id` that was already validated
 * out of the OAuth `authorize` query (`ctx.client`), the realm is pinned to the
 * transaction the server actually authorized, not to an ambient, forgeable
 * cookie. All other cookies on the request (the BA session, CSRF, …) are
 * preserved untouched.
 *
 * The value is percent-encoded, as a cookie value is, so the reader
 * (`parseCookieHeader`, which `decodeURIComponent`s) recovers the identical
 * signed string.
 */
export function headersWithAuthoritativePendingClient(source: Headers, clientId: string): Headers {
  const headers = new Headers(source);
  headers.set(AUTHORITATIVE_PENDING_CLIENT_HEADER, AUTHORITY_PROOF);
  const encoded = encodeURIComponent(buildSignedPendingClientValue(clientId));
  const existing = headers.get("cookie");
  const others = existing
    ? existing
        .split(";")
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && !p.startsWith(`${COOKIE_NAME}=`))
    : [];
  others.push(`${COOKIE_NAME}=${encoded}`);
  headers.set("cookie", others.join("; "));
  return headers;
}

// ─── Internals ────────────────────────────────────────────────────────────────

function parseAndVerify(raw: string): string | null {
  const payload = verifyKeyringToken<{ clientId?: unknown; exp?: unknown }>(
    PENDING_CLIENT_TOKEN_DOMAIN,
    raw,
    authKeyring(),
  );
  if (typeof payload?.clientId !== "string" || typeof payload.exp !== "number") return null;
  return payload.exp < Math.floor(Date.now() / 1000) ? null : payload.clientId;
}

/**
 * Minimal cookie-header parser — we can't pull in a heavy dep just to read
 * one cookie out of band. Matches `name=value; name2=value2` format,
 * respects spaces and quoted values (RFC 6265 §5.4). The value is
 * URL-decoded: the writer runs it through `encodeURIComponent`.
 */
function parseCookieHeader(header: string, name: string): string | null {
  const target = `${name}=`;
  for (const rawPair of header.split(";")) {
    const pair = rawPair.trim();
    if (pair.startsWith(target)) {
      let value = pair.slice(target.length);
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}
