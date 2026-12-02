// SPDX-License-Identifier: Apache-2.0

/**
 * Unit test for the social providers configured in `buildAuth()`: Google and
 * GitHub carry no `mapProfileToUser` override, so `emailVerified` is what the
 * provider itself asserts (Google's `email_verified` id_token claim, GitHub's
 * per-address `/user/emails` flag). Microsoft carries one on purpose: an
 * Entra address counts only when the tenant owns its domain (`xms_edov`).
 *
 * Why a dedicated unit test: the suite has no mock OAuth2 provider to drive
 * Better Auth's social flow end to end, and an override forcing the flag is
 * one line that silently turns a round-trip into an assertion. Testing the
 * config shape is the cheapest regression guard available.
 */

import { describe, it, expect } from "bun:test";
import {
  microsoft,
  type MicrosoftEntraIDProfile,
  type MicrosoftOptions,
} from "better-auth/social-providers";
import { getAuth } from "@appstrate/db/auth";
import { useAuthEnv } from "../helpers/auth-env.ts";

function socialProviderOptions(provider: string): unknown {
  return (getAuth() as { options: { socialProviders?: Record<string, unknown> } }).options
    .socialProviders?.[provider];
}

const SOCIAL_TEST_VARS = {
  GOOGLE_CLIENT_ID: "test-google-client-id",
  GOOGLE_CLIENT_SECRET: "test-google-client-secret",
  GITHUB_CLIENT_ID: "test-github-client-id",
  GITHUB_CLIENT_SECRET: "test-github-client-secret",
  MICROSOFT_CLIENT_ID: "test-microsoft-client-id",
  MICROSOFT_CLIENT_SECRET: "test-microsoft-client-secret",
} as const;

describe("auth social provider config — emailVerified comes from the provider", () => {
  useAuthEnv(SOCIAL_TEST_VARS);

  it.each(["google", "github"])("%s carries no mapProfileToUser override", (provider) => {
    // Without one, `emailVerified` is the provider's own answer (Google's
    // `email_verified` claim, GitHub's per-address `/user/emails` flag), which
    // is what a new row is created with and what the bootstrap-owner proof reads.
    const config = socialProviderOptions(provider) as { mapProfileToUser?: unknown } | undefined;
    expect(config).toBeDefined();
    expect(config?.mapProfileToUser).toBeUndefined();
  });
});

describe("auth social provider config — Microsoft", () => {
  useAuthEnv(SOCIAL_TEST_VARS);

  const profile = (claims: Partial<MicrosoftEntraIDProfile>): MicrosoftEntraIDProfile =>
    ({
      oid: "00000000-0000-0000-0000-000000000001",
      tid: "00000000-0000-0000-0000-0000000000aa",
      email: "ada@example.com",
      name: "Ada",
      ...claims,
    }) as MicrosoftEntraIDProfile;

  const mapProfile = (claims: Partial<MicrosoftEntraIDProfile>): unknown => {
    const config = socialProviderOptions("microsoft") as MicrosoftOptions;
    return config.mapProfileToUser?.(profile(claims));
  };

  it("accepts work and school accounts only by default", () => {
    expect((socialProviderOptions("microsoft") as MicrosoftOptions).tenantId).toBe("organizations");
  });

  it("keeps the address, verified, when the tenant owns its domain", () => {
    expect(mapProfile({ xms_edov: true })).toEqual({ emailVerified: true });
  });

  it("keeps it when idp names the tenant itself", () => {
    expect(
      mapProfile({
        xms_edov: true,
        idp: "https://sts.windows.net/00000000-0000-0000-0000-0000000000aa/",
      }),
    ).toEqual({ emailVerified: true });
  });

  it("keeps it in the v2 issuer form of idp", () => {
    expect(
      mapProfile({
        xms_edov: true,
        idp: "https://login.microsoftonline.com/00000000-0000-0000-0000-0000000000aa/v2.0",
      }),
    ).toEqual({ emailVerified: true });
  });

  // Microsoft sends a personal account's xms_edov as the string "1"
  // (observed on a live token), where a work account gets `true`.
  const PERSONAL = { tid: "9188040d-6c67-4c5b-b112-36a304b66dad" };

  it('keeps a personal account\'s address when xms_edov is "1"', () => {
    expect(mapProfile({ ...PERSONAL, xms_edov: "1" as unknown as boolean })).toEqual({
      emailVerified: true,
    });
  });

  it.each([
    ["xms_edov is false", { xms_edov: false }],
    ["xms_edov is absent", {}],
    ["a personal account has no xms_edov", PERSONAL],
    ["xms_edov is another string", { xms_edov: "0" as unknown as boolean }],
    ["the user is a guest", { xms_edov: true, idp: "https://sts.windows.net/other-tenant/" }],
    [
      "idp only contains the tenant",
      { xms_edov: true, idp: "https://evil.example/00000000-0000-0000-0000-0000000000aa/" },
    ],
    ["the user signed in with Google", { xms_edov: true, idp: "google.com" }],
  ])("drops the address when %s, so the sign-in is refused", (_label, claims) => {
    expect(mapProfile(claims)).toEqual({ email: undefined, emailVerified: false });
  });

  // Through Better Auth's own provider, which spreads the override over the
  // user it decodes from the id_token: proves `email: undefined` really
  // erases the address instead of being dropped by the spread.
  const userInfo = async (claims: Partial<MicrosoftEntraIDProfile>) => {
    const config = socialProviderOptions("microsoft") as MicrosoftOptions;
    const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
    const idToken = `${encode({ alg: "none" })}.${encode(profile(claims))}.`;
    return (await microsoft(config).getUserInfo({ idToken }))?.user;
  };

  it("signs in through Better Auth with the address verified", async () => {
    expect(await userInfo({ xms_edov: true })).toMatchObject({
      email: "ada@example.com",
      emailVerified: true,
    });
  });

  it("signs a personal account in through Better Auth with the address verified", async () => {
    expect(await userInfo({ ...PERSONAL, xms_edov: "1" as unknown as boolean })).toMatchObject({
      email: "ada@example.com",
      emailVerified: true,
    });
  });

  it("leaves Better Auth no address to sign in with when refused", async () => {
    const user = await userInfo({ xms_edov: false });
    expect(user?.email).toBeUndefined();
    expect(user?.emailVerified).toBe(false);
  });

  it("asks for sign-in scopes only and has no id_token sign-in door", () => {
    const config = socialProviderOptions("microsoft") as MicrosoftOptions;
    expect(config.disableDefaultScope).toBe(true);
    expect(config.scope).toEqual(["openid", "profile", "email"]);
    expect(config.disableIdTokenSignIn).toBe(true);
  });

  it("asks Microsoft to show its account picker", async () => {
    const config = socialProviderOptions("microsoft") as MicrosoftOptions;
    const url = await microsoft(config).createAuthorizationURL({
      state: "state",
      codeVerifier: "verifier",
      redirectURI: "http://localhost/api/auth/callback/microsoft",
    });
    expect(url.searchParams.get("prompt")).toBe("select_account");
  });
});

describe("auth social provider config — Microsoft unset", () => {
  useAuthEnv({ MICROSOFT_CLIENT_ID: undefined, MICROSOFT_CLIENT_SECRET: undefined });

  it("is not registered without its credentials", () => {
    expect(socialProviderOptions("microsoft")).toBeUndefined();
  });
});
