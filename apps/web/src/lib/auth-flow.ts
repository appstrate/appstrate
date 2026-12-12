// SPDX-License-Identifier: Apache-2.0

/** Decisions of the built-in (non-OIDC) auth screens, as pure functions. */

import { hasVerificationLinkError } from "./auth-errors";
import { accountPath } from "./addresses";

/**
 * SECURITY: accept only same-origin relative paths (open-redirect guard for a `returnTo`
 * that may come from an attacker-controlled email). Rejects protocol-relative and
 * absolute-scheme values, including the backslash bypass (`/\evil.com`) that browsers
 * normalize to `//evil.com`. The one guard of the SPA's post-sign-in redirects: the built-in
 * screens' and the OIDC callback's (`decodeStateRedirect`). Malformed falls through to `/`.
 */
export function sanitizeReturnTo(raw: string | null | undefined): string | undefined {
  if (!raw || !raw.startsWith("/")) return undefined;
  const normalized = raw.replace(/\\/g, "/");
  // Protocol-relative (`//host`) after backslash normalization → reject.
  if (normalized.startsWith("//")) return undefined;
  return raw;
}

/**
 * Where a signed-out visitor lands outside the auth routes, and the address sign-in returns to
 * (`from`, the login page's `state.from`, read by `HostedAuthGate` and the signed-in `/login`). A
 * failed verification link lands on its screen and an email-change landing on the bare login page:
 * neither is an address to come back to. Nor is the address a reader was on when they signed out
 * (`onPurpose`): the next sign-in may be another account's, and goes home.
 */
export function signedOutHandOff(
  {
    pathname,
    search,
    hash,
  }: {
    pathname: string;
    search: string;
    hash: string;
  },
  onPurpose: boolean,
): { to: string; from?: string } {
  if (new URLSearchParams(search).has("email_change")) return { to: "/login" };
  if (hasVerificationLinkError(search)) return { to: `/verify-email${search}` };
  // The root is home, where sign-in lands anyway.
  const from =
    onPurpose || pathname === "/" ? undefined : sanitizeReturnTo(`${pathname}${search}${hash}`);
  return from ? { to: "/login", from } : { to: "/login" };
}

/** Where a reader who has just signed in on the login page goes: the hand-off's address, or home. */
export function signedInLoginDestination(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  return (typeof from === "string" && sanitizeReturnTo(from)) || "/";
}

/** Better Auth answers 200 whether or not the address was free: the session tells if it changed. */
export function emailWasChanged(requested: string, sessionEmail: string | undefined): boolean {
  return sessionEmail === requested.trim().toLowerCase();
}

/** The route rendering the form (`/account` redirects there and drops the query). Carries no address, so a crafted link prints none. */
export const EMAIL_CHANGE_CALLBACK_URL = `${accountPath("general")}?email_change=1`;

export function emailChangeLanding(search: string): "failed" | "refused" | "accepted" | null {
  const params = new URLSearchParams(search);
  if (!params.has("email_change")) return null;
  if (params.get("error") === "email_change_refused") return "refused";
  return hasVerificationLinkError(search) ? "failed" : "accepted";
}
