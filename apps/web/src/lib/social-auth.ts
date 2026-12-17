// SPDX-License-Identifier: Apache-2.0

/**
 * Social sign-in and account linking, and the refusal Better Auth reports back: its OAuth
 * callback redirects to the `errorCallbackURL` the flow started with, `?error=<code>` appended
 * (with an `error_description` for some refusals). Two cases carry no such URL and still end on
 * Better Auth's own error page: a callback request it cannot parse (`invalid_callback_request`),
 * and a state it cannot read (`state_not_found`, a state unknown or already used, or any other
 * failure to read it, as `internal_server_error`). An `internal_server_error` raised after the
 * state was read (a link it could not write) does come back, and reads as the generic sentence.
 */

import i18n from "../i18n";
import { hasVerificationLinkError } from "./auth-errors";
import { refusalMessage } from "./mutation-error";
import { searchOf } from "./url-search";
import { accountPath } from "./addresses";

/**
 * The callback refusals a page shows by their own sentence (`apiError.<code>`, `common.json`): what
 * Better Auth and the platform's signup gate answer a social sign-in or link. Any other code reads
 * as the page's generic sentence, so a crafted link cannot borrow an unrelated refusal, nor a
 * property of the sentence table (`constructor`, `__proto__`).
 */
export const SOCIAL_AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  // The provider's answer to a declined consent screen, passed through by Better Auth. The CLI's
  // device flow (RFC 8628) answers the same code to a declined approval; the CLI reads that one.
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

/** Where a page goes once it has read the refusal: its own address without it, history kept. */
export interface SocialAuthErrorCleanup {
  to: { search: string; hash: string };
  options: { replace: true; state: unknown };
}

/**
 * The navigation that drops a refusal from the address once read, so a reload or a step back does
 * not show it again; `null` when the address carries none (a verification link's `?error=` is left
 * to its own screen).
 */
export function socialAuthErrorCleanup(location: {
  search: string;
  hash: string;
  state: unknown;
}): SocialAuthErrorCleanup | null {
  if (socialAuthErrorCode(location.search) === null) return null;
  return {
    to: { search: withoutSocialAuthError(location.search), hash: location.hash },
    options: { replace: true, state: location.state },
  };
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
  return { provider, callbackURL: accountPath(), errorCallbackURL: errorCallbackURL(here) };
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
