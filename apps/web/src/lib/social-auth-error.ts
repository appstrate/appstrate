// SPDX-License-Identifier: Apache-2.0

/**
 * Social sign-in and account linking, and the refusal Better Auth reports back: its OAuth
 * callback redirects to the `errorCallbackURL` the flow started with, `?error=<code>` appended
 * (with an `error_description` for some refusals). A state it cannot read at all
 * (`state_not_found`, a state unknown or already used) carries no such URL and still ends on its
 * own error page.
 */

import i18n from "../i18n";
import { hasVerificationLinkError } from "./auth-errors";
import { refusalMessage } from "./mutation-error";
import { searchOf } from "./url-search";

/**
 * The callback refusals a page shows by their own sentence (`apiError.<code>`, `common.json`): what
 * Better Auth and the platform's signup gate answer a social sign-in or link. Any other code reads
 * as the page's generic sentence, so a crafted link cannot borrow an unrelated refusal.
 */
export const SOCIAL_AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  // The provider's answer to a declined consent screen, passed through by Better Auth.
  "access_denied",
  // The OAuth transaction expired, or came back without this browser's state cookie.
  "state_mismatch",
  "email_not_found",
  "signup_disabled",
  "signup_domain_not_allowed",
  "account_not_linked",
  "account_already_linked_to_different_user",
  "unable_to_link_account",
]);

const ERROR_PARAMS = ["error", "error_description"];

/** `search` without the refusal Better Auth appended, so it neither sticks to the tab nor stacks on a retry. */
export function withoutSocialAuthError(search: string): string {
  const params = new URLSearchParams(search);
  for (const name of ERROR_PARAMS) params.delete(name);
  return searchOf(params);
}

interface Here {
  pathname: string;
  search: string;
}

/** The body of `signIn.social` and of `linkSocial`. */
export interface SocialAuthRequest<P extends string> {
  provider: P;
  callbackURL: string;
  errorCallbackURL: string;
}

/** Where a refused flow returns: the page it started from, which shows the refusal. */
function errorCallbackURL(here: Here): string {
  return `${here.pathname}${withoutSocialAuthError(here.search)}`;
}

/**
 * The body of `signIn.social`. Success lands on `callbackURL`, else on the login page carrying the
 * page's `redirect`, else on `/`.
 */
export function socialSignInRequest<P extends string>(
  provider: P,
  here: Here,
  callbackURL?: string,
): SocialAuthRequest<P> {
  const redirect = new URLSearchParams(here.search).get("redirect");
  return {
    provider,
    callbackURL:
      callbackURL ?? (redirect ? `/login?redirect=${encodeURIComponent(redirect)}` : "/"),
    errorCallbackURL: errorCallbackURL(here),
  };
}

/** The body of `linkSocial`, started from the security page. */
export function linkSocialRequest<P extends string>(provider: P, here: Here): SocialAuthRequest<P> {
  return { provider, callbackURL: "/preferences", errorCallbackURL: errorCallbackURL(here) };
}

/**
 * The refusal code a page was sent back with, or `null`. A verification link's own `?error=`
 * (`INVALID_TOKEN`, …), which an invitation page also receives, is not one.
 */
export function socialAuthErrorCode(search: string): string | null {
  if (hasVerificationLinkError(search)) return null;
  return new URLSearchParams(search).get("error") || null;
}

/** The refusal's sentence, else the page's generic one (`fallbackKey`, `settings`). */
export function socialAuthErrorMessage(code: string, fallbackKey: string): string {
  const sentence = SOCIAL_AUTH_ERROR_CODES.has(code) ? refusalMessage({ code }) : null;
  return sentence ?? i18n.t(fallbackKey, { ns: "settings" });
}
