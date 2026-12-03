// SPDX-License-Identifier: Apache-2.0

/**
 * Unit test for the social providers configured in `buildAuth()`: Google and
 * GitHub carry no `mapProfileToUser` override, so `emailVerified` is what the
 * provider itself asserts (Google's `email_verified` id_token claim, GitHub's
 * per-address `/user/emails` flag). Microsoft carries one on purpose: an
 * Entra address counts only when `MICROSOFT_TENANT_ID` admits the token's
 * tenant and that tenant owns the address's domain (`xms_edov`).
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

const WORK_TID = "00000000-0000-0000-0000-0000000000aa";
const CONSUMER_TID = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** An id_token payload; its `iss` names its own tenant unless the claims say otherwise. */
const profile = (claims: Partial<MicrosoftEntraIDProfile>): MicrosoftEntraIDProfile => {
  const tid = claims.tid ?? WORK_TID;
  return {
    oid: "00000000-0000-0000-0000-000000000001",
    tid,
    iss: `https://login.microsoftonline.com/${tid}/v2.0`,
    email: "ada@example.com",
    name: "Ada",
    ...claims,
  } as MicrosoftEntraIDProfile;
};

const microsoftOptions = (): MicrosoftOptions =>
  socialProviderOptions("microsoft") as MicrosoftOptions;

const mapProfile = (claims: Partial<MicrosoftEntraIDProfile>): unknown =>
  microsoftOptions().mapProfileToUser?.(profile(claims));

/** Through Better Auth's own provider, which spreads the override over the user it decodes. */
const userInfo = async (claims: Partial<MicrosoftEntraIDProfile>) => {
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const idToken = `${encode({ alg: "none" })}.${encode(profile(claims))}.`;
  return (await microsoft(microsoftOptions()).getUserInfo({ idToken }))?.user;
};

const ACCEPTED = { emailVerified: true };
const REFUSED = { email: undefined, emailVerified: false };

// Microsoft sends a personal account's xms_edov as the string "1"
// (observed on a live token), where a work account gets `true`.
const PERSONAL = { tid: CONSUMER_TID, xms_edov: "1" as unknown as boolean };

describe("auth social provider config — Microsoft", () => {
  useAuthEnv(SOCIAL_TEST_VARS);

  it("accepts work and school accounts only by default", () => {
    expect(microsoftOptions().tenantId).toBe("organizations");
  });

  it("keeps the address, verified, when the tenant owns its domain", () => {
    expect(mapProfile({ xms_edov: true })).toEqual(ACCEPTED);
  });

  it("keeps it when idp names the tenant itself", () => {
    expect(mapProfile({ xms_edov: true, idp: `https://sts.windows.net/${WORK_TID}/` })).toEqual(
      ACCEPTED,
    );
  });

  it("keeps it in the v2 issuer form of idp", () => {
    expect(
      mapProfile({ xms_edov: true, idp: `https://login.microsoftonline.com/${WORK_TID}/v2.0` }),
    ).toEqual(ACCEPTED);
  });

  it.each([
    ["xms_edov is false", { xms_edov: false }],
    ["xms_edov is absent", {}],
    ["xms_edov is another string", { xms_edov: "0" as unknown as boolean }],
    ["the user is a guest", { xms_edov: true, idp: "https://sts.windows.net/other-tenant/" }],
    ["idp only contains the tenant", { xms_edov: true, idp: `https://evil.example/${WORK_TID}/` }],
    ["the user signed in with Google", { xms_edov: true, idp: "google.com" }],
    // Better Auth checks neither in the redirect flow: the rule is the only check.
    ["the account is a personal one", PERSONAL],
    [
      "the issuer names another tenant",
      { xms_edov: true, iss: `https://login.microsoftonline.com/${CONSUMER_TID}/v2.0` },
    ],
    [
      "the issuer is not Microsoft's",
      { xms_edov: true, iss: `https://evil.example/${WORK_TID}/v2.0` },
    ],
  ])("drops the address when %s, so the sign-in is refused", (_label, claims) => {
    expect(mapProfile(claims)).toEqual(REFUSED);
  });

  // Proves `email: undefined` really erases the address instead of being
  // dropped by Better Auth's spread.
  it("signs in through Better Auth with the address verified", async () => {
    expect(await userInfo({ xms_edov: true })).toMatchObject({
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
    const config = microsoftOptions();
    expect(config.disableDefaultScope).toBe(true);
    expect(config.scope).toEqual(["openid", "profile", "email"]);
    expect(config.disableIdTokenSignIn).toBe(true);
  });

  it("asks Microsoft to show its account picker", async () => {
    const url = await microsoft(microsoftOptions()).createAuthorizationURL({
      state: "state",
      codeVerifier: "verifier",
      redirectURI: "http://localhost/api/auth/callback/microsoft",
    });
    expect(url.searchParams.get("prompt")).toBe("select_account");
  });
});

describe("auth social provider config — Microsoft open to every account (common)", () => {
  useAuthEnv({ ...SOCIAL_TEST_VARS, MICROSOFT_TENANT_ID: "common" });

  it("keeps a work account's address", () => {
    expect(mapProfile({ xms_edov: true })).toEqual(ACCEPTED);
  });

  it('keeps a personal account\'s address when xms_edov is "1"', () => {
    expect(mapProfile(PERSONAL)).toEqual(ACCEPTED);
  });

  it("signs a personal account in through Better Auth with the address verified", async () => {
    expect(await userInfo(PERSONAL)).toMatchObject({
      email: "ada@example.com",
      emailVerified: true,
    });
  });

  it.each([
    ["a personal account has no xms_edov", { tid: CONSUMER_TID }],
    [
      "the issuer names another tenant than the token's",
      { ...PERSONAL, iss: `https://login.microsoftonline.com/${WORK_TID}/v2.0` },
    ],
  ])("drops the address when %s", (_label, claims) => {
    expect(mapProfile(claims)).toEqual(REFUSED);
  });
});

describe("auth social provider config — Microsoft personal accounts only (consumers)", () => {
  useAuthEnv({ ...SOCIAL_TEST_VARS, MICROSOFT_TENANT_ID: "consumers" });

  it("keeps a personal account's address", () => {
    expect(mapProfile(PERSONAL)).toEqual(ACCEPTED);
  });

  it("drops a work account's address", () => {
    expect(mapProfile({ xms_edov: true })).toEqual(REFUSED);
  });
});

describe("auth social provider config — Microsoft single tenant", () => {
  // Upper case on purpose: the env accepts any GUID, the claim is lower case.
  useAuthEnv({ ...SOCIAL_TEST_VARS, MICROSOFT_TENANT_ID: WORK_TID.toUpperCase() });

  it("keeps a member of that tenant", () => {
    expect(mapProfile({ xms_edov: true })).toEqual(ACCEPTED);
  });

  it.each([
    ["another tenant", { tid: "00000000-0000-0000-0000-0000000000bb", xms_edov: true }],
    ["a personal account", PERSONAL],
  ])("drops %s", (_label, claims) => {
    expect(mapProfile(claims)).toEqual(REFUSED);
  });
});

describe("auth social provider config — Microsoft unset", () => {
  useAuthEnv({ MICROSOFT_CLIENT_ID: undefined, MICROSOFT_CLIENT_SECRET: undefined });

  it("is not registered without its credentials", () => {
    expect(socialProviderOptions("microsoft")).toBeUndefined();
  });
});
