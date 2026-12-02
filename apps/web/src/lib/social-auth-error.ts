// SPDX-License-Identifier: Apache-2.0

/**
 * A failed social sign-in or account link, as Better Auth reports it back to the SPA: its OAuth
 * callback redirects to the `errorCallbackURL` the flow started with, `?error=<code>` appended.
 */

/** The parameters Better Auth appends to `errorCallbackURL`. */
const ERROR_PARAMS = ["error", "error_description"];

/**
 * Where a failed social sign-in or link returns: the page it started from, so the refusal shows
 * next to the button that was clicked. The error of an earlier attempt is dropped, so a retry does
 * not carry two.
 */
export function socialErrorCallbackURL(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  for (const name of ERROR_PARAMS) params.delete(name);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** Callback error code → its sentence in `settings.json`. Any other code reads as the generic one. */
const ERROR_KEYS: Record<string, string> = {
  // The user declined the consent screen at the provider.
  access_denied: "socialAuthError.accessDenied",
  // No email from the provider, or one the platform refuses to trust.
  email_not_found: "socialAuthError.emailNotFound",
  email_not_verified: "socialAuthError.emailNotVerified",
  // The OAuth transaction expired or came back in another browser. A state Better Auth cannot read
  // at all carries no error URL: that one still ends on its own error page.
  state_mismatch: "socialAuthError.state",
  signup_disabled: "socialAuthError.signupDisabled",
  signup_domain_not_allowed: "socialAuthError.signupDomainNotAllowed",
  // An account holds the address and this provider is not trusted to join it.
  account_not_linked: "socialAuthError.accountNotLinked",
  account_already_linked_to_different_user: "socialAuthError.accountLinkedToOtherUser",
  email_does_not_match: "socialAuthError.emailDoesNotMatch",
};

/** The translation key of the refusal a page was sent back with, or `null` when it carries none. */
export function socialAuthErrorKey(search: string): string | null {
  const code = new URLSearchParams(search).get("error");
  if (!code) return null;
  return ERROR_KEYS[code] ?? "socialAuthError.unknown";
}
