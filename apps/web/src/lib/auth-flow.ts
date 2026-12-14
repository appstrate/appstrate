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
 * Where a signed-out visitor lands, and the address sign-in returns to (`from`). Never a failed
 * verification link, an email-change landing, or the page of a deliberate sign-out (`onPurpose`):
 * the next sign-in may be another account's.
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
  const from =
    onPurpose || pathname === "/" ? undefined : sanitizeReturnTo(`${pathname}${search}${hash}`);
  return from ? { to: "/login", from } : { to: "/login" };
}

export function signedInLoginDestination(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  return (typeof from === "string" && sanitizeReturnTo(from)) || "/";
}

/** Better Auth answers 200 whether or not the address was free: the session tells if it changed. */
export function emailWasChanged(requested: string, sessionEmail: string | undefined): boolean {
  return sessionEmail === requested.trim().toLowerCase();
}

/** Carries no address, so a crafted link prints none. */
export const EMAIL_CHANGE_CALLBACK_URL = `${accountPath("general")}?email_change=1`;

export function emailChangeLanding(search: string): "failed" | "refused" | "accepted" | null {
  const params = new URLSearchParams(search);
  if (!params.has("email_change")) return null;
  if (params.get("error") === "email_change_refused") return "refused";
  return hasVerificationLinkError(search) ? "failed" : "accepted";
}
