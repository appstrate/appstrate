// SPDX-License-Identifier: Apache-2.0

/**
 * A failed social sign-in or account link, as Better Auth reports it back to the SPA: its OAuth
 * callback redirects to the `errorCallbackURL` the flow started with, `?error=<code>` appended
 * (with an `error_description` for some refusals).
 */

import i18n from "../i18n";
import { hasVerificationLinkError } from "./auth-errors";
import { refusalMessage } from "./mutation-error";
import { searchOf } from "./url-search";

const ERROR_PARAMS = ["error", "error_description"];

/** `search` without the refusal Better Auth appended, so it neither sticks to the tab nor stacks on a retry. */
export function withoutSocialAuthError(search: string): string {
  const params = new URLSearchParams(search);
  for (const name of ERROR_PARAMS) params.delete(name);
  return searchOf(params);
}

/** Where a failed social sign-in or link returns: the page it started from, so the refusal shows next to its button. */
export function socialErrorCallbackURL(pathname: string, search: string): string {
  return `${pathname}${withoutSocialAuthError(search)}`;
}

/**
 * The refusal code a page was sent back with, or `null`. A verification link's own `?error=`
 * (`INVALID_TOKEN`, …), which an invitation page also receives, is not one.
 */
export function socialAuthErrorCode(search: string): string | null {
  if (hasVerificationLinkError(search)) return null;
  return new URLSearchParams(search).get("error") || null;
}

/** The refusal's sentence (`apiError.<code>`), else the generic one the page passes. */
export function socialAuthErrorMessage(code: string, fallbackKey: string): string {
  return refusalMessage({ code }) ?? i18n.t(fallbackKey, { ns: "settings" });
}
