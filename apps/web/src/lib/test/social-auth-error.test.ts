// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import fr from "../../locales/fr/settings.json";
import en from "../../locales/en/settings.json";
import { socialAuthErrorKey, socialErrorCallbackURL } from "../social-auth-error";

describe("socialErrorCallbackURL", () => {
  it("returns to the page the flow started from", () => {
    expect(socialErrorCallbackURL("/login", "")).toBe("/login");
    expect(socialErrorCallbackURL("/preferences/security", "")).toBe("/preferences/security");
  });

  it("keeps the page's own parameters, such as the post-login redirect", () => {
    expect(socialErrorCallbackURL("/login", "?redirect=%2Finvite%2Fabc")).toBe(
      "/login?redirect=%2Finvite%2Fabc",
    );
  });

  it("drops the error of an earlier attempt", () => {
    expect(
      socialErrorCallbackURL(
        "/login",
        "?redirect=%2Fagents&error=state_mismatch&error_description=Expired",
      ),
    ).toBe("/login?redirect=%2Fagents");
    expect(socialErrorCallbackURL("/register", "?error=email_not_found")).toBe("/register");
  });
});

describe("socialAuthErrorKey", () => {
  it("is null when the page carries no error", () => {
    expect(socialAuthErrorKey("")).toBeNull();
    expect(socialAuthErrorKey("?redirect=%2F")).toBeNull();
    expect(socialAuthErrorKey("?error=")).toBeNull();
  });

  it("names a known refusal by its own sentence", () => {
    expect(socialAuthErrorKey("?error=email_not_found")).toBe("socialAuthError.emailNotFound");
    expect(socialAuthErrorKey("?error=signup_domain_not_allowed")).toBe(
      "socialAuthError.signupDomainNotAllowed",
    );
    expect(socialAuthErrorKey("?error=account_already_linked_to_different_user")).toBe(
      "socialAuthError.accountLinkedToOtherUser",
    );
  });

  it("names an expired OAuth transaction", () => {
    expect(socialAuthErrorKey("?error=state_mismatch")).toBe("socialAuthError.state");
  });

  it("falls back to the generic sentence for a code it does not know", () => {
    expect(socialAuthErrorKey("?error=unable_to_create_user")).toBe("socialAuthError.unknown");
    expect(socialAuthErrorKey("?error=internal_server_error")).toBe("socialAuthError.unknown");
  });

  it("has a sentence in both locales for every key it can return", () => {
    const codes = [
      "access_denied",
      "email_not_found",
      "email_not_verified",
      "state_mismatch",
      "signup_disabled",
      "signup_domain_not_allowed",
      "account_not_linked",
      "account_already_linked_to_different_user",
      "email_does_not_match",
      "something_else",
    ];
    for (const code of codes) {
      const key = socialAuthErrorKey(`?error=${code}`)!;
      expect((fr as Record<string, string>)[key]).toBeString();
      expect((en as Record<string, string>)[key]).toBeString();
    }
  });
});
