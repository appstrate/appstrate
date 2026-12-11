// SPDX-License-Identifier: Apache-2.0

/** Decisions of the built-in (non-OIDC) auth screens, as pure functions. */

import { hasVerificationLinkError } from "./auth-errors";
import { accountPath } from "./addresses";

/** Where a signed-out visitor lands outside the auth routes; a failed verification link says so. */
export function signedOutDestination(search: string): string {
  if (new URLSearchParams(search).has("email_change")) return "/login";
  return hasVerificationLinkError(search) ? `/verify-email${search}` : "/login";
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
