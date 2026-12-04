// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  linkSocialRequest,
  socialAuthErrorCleanup,
  socialAuthErrorCode,
  socialAuthErrorMessage,
  socialSignInRequest,
  withoutSocialAuthError,
} from "../social-auth";

await i18nReady;

describe("socialSignInRequest", () => {
  it("returns a refusal to the page the sign-in started from", () => {
    expect(socialSignInRequest("github", { pathname: "/login", search: "" })).toEqual({
      provider: "github",
      callbackURL: "/",
      errorCallbackURL: "/login",
    });
  });

  it("carries the login page's redirect on both legs", () => {
    expect(
      socialSignInRequest("google", { pathname: "/login", search: "?redirect=%2Fagents" }),
    ).toEqual({
      provider: "google",
      callbackURL: "/login?redirect=%2Fagents",
      errorCallbackURL: "/login?redirect=%2Fagents",
    });
  });

  it("lands where the caller says, and comes back to the caller's page on a refusal", () => {
    expect(
      socialSignInRequest(
        "github",
        { pathname: "/invite/tok_1/accept", search: "" },
        "/invite/tok_1/accept",
      ),
    ).toEqual({
      provider: "github",
      callbackURL: "/invite/tok_1/accept",
      errorCallbackURL: "/invite/tok_1/accept",
    });
  });

  it("drops the error of an earlier attempt", () => {
    expect(
      socialSignInRequest("github", {
        pathname: "/login",
        search: "?redirect=%2Fagents&error=state_mismatch&error_description=x",
      }).errorCallbackURL,
    ).toBe("/login?redirect=%2Fagents");
  });
});

describe("linkSocialRequest", () => {
  it("returns a refusal to the security page", () => {
    expect(linkSocialRequest("google", { pathname: "/preferences/security", search: "" })).toEqual({
      provider: "google",
      callbackURL: "/preferences",
      errorCallbackURL: "/preferences/security",
    });
  });
});

describe("withoutSocialAuthError", () => {
  it("removes the code and its description, and nothing else", () => {
    expect(withoutSocialAuthError("?error=signup_disabled&error_description=signup_disabled")).toBe(
      "",
    );
    expect(withoutSocialAuthError("?redirect=%2F&error=access_denied")).toBe("?redirect=%2F");
  });
});

describe("socialAuthErrorCleanup", () => {
  it("puts back the address without the refusal, keeping its query, hash and history state", () => {
    expect(
      socialAuthErrorCleanup({
        search: "?redirect=%2Fagents&error=access_denied&error_description=x",
        hash: "#social",
        state: { email: "a@example.test" },
      }),
    ).toEqual({
      to: { search: "?redirect=%2Fagents", hash: "#social" },
      options: { replace: true, state: { email: "a@example.test" } },
    });
  });

  it("leaves an address without a refusal, or with a verification link's, as it is", () => {
    expect(socialAuthErrorCleanup({ search: "?redirect=%2F", hash: "", state: null })).toBeNull();
    expect(
      socialAuthErrorCleanup({ search: "?error=INVALID_TOKEN", hash: "", state: null }),
    ).toBeNull();
  });
});

describe("socialAuthErrorCode", () => {
  it("is the `error` parameter, or null without one", () => {
    expect(socialAuthErrorCode("?redirect=%2F&error=signup_disabled")).toBe("signup_disabled");
    expect(socialAuthErrorCode("?redirect=%2F")).toBeNull();
    expect(socialAuthErrorCode("?error=")).toBeNull();
  });

  it("leaves a verification link's error to its own screen", () => {
    expect(socialAuthErrorCode("?error=INVALID_TOKEN")).toBeNull();
    expect(socialAuthErrorCode("?error=TOKEN_EXPIRED")).toBeNull();
  });
});

describe("socialAuthErrorMessage", () => {
  const generic = () => i18n.t("login.socialFailed", { ns: "settings" });

  it("is a social refusal's own sentence", () => {
    expect(socialAuthErrorMessage("signup_domain_not_allowed", "login.socialFailed")).toBe(
      i18n.t("apiError.signup_domain_not_allowed", { ns: "common" }),
    );
    expect(socialAuthErrorMessage("access_denied", "login.socialFailed")).toBe(
      i18n.t("apiError.access_denied", { ns: "common" }),
    );
  });

  it("is the page's generic sentence for any other code", () => {
    expect(socialAuthErrorMessage("unable_to_create_user", "login.socialFailed")).toBe(generic());
  });

  it("does not lend a crafted link another flow's refusal", () => {
    expect(socialAuthErrorMessage("quota_exceeded", "login.socialFailed")).toBe(generic());
    expect(socialAuthErrorMessage("invalid_input", "login.socialFailed")).toBe(generic());
  });

  // The allowlist answers before any table is read, so a property name is just an unknown code.
  it("reads a code naming an object property as an unknown code", () => {
    expect(socialAuthErrorMessage("constructor", "login.socialFailed")).toBe(generic());
    expect(socialAuthErrorMessage("__proto__", "login.socialFailed")).toBe(generic());
  });
});
