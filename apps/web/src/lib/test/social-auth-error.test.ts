// SPDX-License-Identifier: Apache-2.0

import { afterAll, describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  socialAuthErrorCode,
  socialAuthErrorMessage,
  socialErrorCallbackURL,
  withoutSocialAuthError,
} from "../social-auth-error";

await i18nReady;

afterAll(async () => {
  await i18n.changeLanguage("fr");
});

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
        "?redirect=%2Fagents&error=state_mismatch&error_description=x",
      ),
    ).toBe("/login?redirect=%2Fagents");
    expect(socialErrorCallbackURL("/register", "?error=email_not_found")).toBe("/register");
  });
});

describe("withoutSocialAuthError", () => {
  it("removes the code and its description, and nothing else", () => {
    expect(withoutSocialAuthError("?error=signup_disabled&error_description=signup_disabled")).toBe(
      "",
    );
    expect(withoutSocialAuthError("?redirect=%2F&error=access_denied")).toBe("?redirect=%2F");
    expect(withoutSocialAuthError("?redirect=%2F")).toBe("?redirect=%2F");
  });
});

describe("socialAuthErrorCode", () => {
  it("is the `error` parameter", () => {
    expect(socialAuthErrorCode("?redirect=%2F&error=signup_disabled")).toBe("signup_disabled");
  });

  it("is null when the page carries none", () => {
    expect(socialAuthErrorCode("")).toBeNull();
    expect(socialAuthErrorCode("?redirect=%2F")).toBeNull();
    expect(socialAuthErrorCode("?error=")).toBeNull();
  });

  it("leaves a verification link's error to its own screen", () => {
    expect(socialAuthErrorCode("?error=INVALID_TOKEN")).toBeNull();
    expect(socialAuthErrorCode("?error=TOKEN_EXPIRED")).toBeNull();
  });
});

describe("socialAuthErrorMessage", () => {
  it("is the refusal's own sentence", () => {
    expect(socialAuthErrorMessage("signup_domain_not_allowed", "login.socialFailed")).toBe(
      i18n.t("apiError.signup_domain_not_allowed", { ns: "common" }),
    );
    expect(socialAuthErrorMessage("state_mismatch", "login.socialFailed")).toBe(
      i18n.t("apiError.state_mismatch", { ns: "common" }),
    );
  });

  it("is the page's generic sentence for a code without one", () => {
    const generic = i18n.t("login.socialFailed", { ns: "settings" });
    expect(socialAuthErrorMessage("unable_to_create_user", "login.socialFailed")).toBe(generic);
  });

  it("reads a crafted code naming an object property as an unknown code", () => {
    const generic = i18n.t("login.socialFailed", { ns: "settings" });
    for (const code of ["toString", "valueOf", "hasOwnProperty", "constructor", "__proto__"]) {
      expect(socialAuthErrorMessage(code, "login.socialFailed")).toBe(generic);
    }
  });

  it("has a sentence in both locales for every code it names", async () => {
    const codes = [
      "access_denied",
      "state_mismatch",
      "email_not_found",
      "signup_disabled",
      "signup_domain_not_allowed",
      "account_not_linked",
      "account_already_linked_to_different_user",
      "unable_to_link_account",
    ];
    for (const lang of ["fr", "en"]) {
      await i18n.changeLanguage(lang);
      const generic = i18n.t("login.socialFailed", { ns: "settings" });
      for (const code of codes) {
        expect(socialAuthErrorMessage(code, "login.socialFailed")).not.toBe(generic);
      }
    }
  });
});
