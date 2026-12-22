// SPDX-License-Identifier: Apache-2.0

/**
 * E2E — per-space social auth.
 *
 * Verifies how `space_social_providers` wires into the OIDC login surface:
 *
 *   1. **Button gating** — for `level=space` clients, the login /
 *      register pages render the Google/GitHub buttons ONLY when a matching
 *      per-space row exists.
 *   2. **Credential injection** — a social sign-in whose transaction heads
 *      for a space client's authorize endpoint runs on the TENANT's OAuth App,
 *      on both legs, decided by that destination and not by a signed
 *      `oidc_pending_client` cookie a browser might still send.
 *   3. **Refusal** — such a sign-in (or account link, or callback) naming a
 *      provider the space has not configured is refused, even though the
 *      instance has creds for it; org-level and platform flows keep the
 *      instance creds.
 *
 * The outbound answer's `url` carries the `client_id` BA used; the callback
 * tests stub the provider's token endpoint and read the `client_id` it got.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { prefixedId } from "@appstrate/db/ids";
import { db } from "@appstrate/db/client";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  session as sessionTable,
  user as userTable,
  organizations,
  organizationMembers,
  spaces,
  spaceSocialProviders,
} from "@appstrate/db/schema";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { createTestContext } from "../../../../../../test/helpers/auth.ts";
import { useAuthEnv } from "../../../../../../test/helpers/auth-env.ts";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import { createClient, _resetClientCache } from "../../../services/oauth-admin.ts";
import {
  upsertSocialProvider,
  _clearSocialCacheForTesting,
  _setSocialSpy,
  type SpiedSocialResolve,
} from "../../../services/social.ts";
import { headersWithAuthoritativePendingClient } from "../../../services/pending-client-cookie.ts";
import oidcModule from "../../../index.ts";
import { withEnv } from "../../../../../../test/helpers/env.ts";

const app = getTestApp({ modules: [oidcModule] });

const TENANT_GOOGLE_CLIENT_ID = "tenant-acme.apps.googleusercontent.com";
const TENANT_GOOGLE_SECRET = "tenant-acme-google-secret";
const NOT_CONFIGURED = "social_provider_not_configured";

async function setupSpaceClient(opts: {
  google?: boolean;
  /** `true`, or the GitHub client id to store for the space. */
  github?: boolean | string;
}): Promise<{ orgId: string; spaceId: string; clientId: string }> {
  const ownerId = `user-${crypto.randomUUID()}`;
  await db.insert(userTable).values({
    id: ownerId,
    email: `owner-${ownerId}@test.local`,
    name: "Owner",
    emailVerified: true,
  });
  const [org] = await db
    .insert(organizations)
    .values({
      name: "Per-Space Social",
      slug: `soc-e2e-${crypto.randomUUID().slice(0, 8)}`,
      createdBy: ownerId,
    })
    .returning();
  await db.insert(organizationMembers).values({ orgId: org!.id, userId: ownerId, role: "owner" });

  const spaceId = prefixedId("spc");
  await db.insert(spaces).values({
    id: spaceId,
    orgId: org!.id,
    name: "Default",
    isDefault: true,
    createdBy: ownerId,
  });

  const client = await createClient({
    level: "space",
    name: "E2E Social Client",
    redirectUris: ["https://acme.example.com/oauth/callback"],
    referencedSpaceId: spaceId,
    // The "register page shows both buttons" test hits GET /register which
    // is now gated by `allowSignup` on every level — opt in.
    allowSignup: true,
  });

  if (opts.google) {
    await upsertSocialProvider(spaceId, "google", {
      clientId: TENANT_GOOGLE_CLIENT_ID,
      clientSecret: TENANT_GOOGLE_SECRET,
    });
  }
  if (opts.github) {
    await upsertSocialProvider(spaceId, "github", {
      clientId: typeof opts.github === "string" ? opts.github : "tenant-github-id",
      clientSecret: "tenant-github-secret",
    });
  }

  return { orgId: org!.id, spaceId, clientId: client.clientId };
}

/** A validly signed `oidc_pending_client` cookie for `clientId`, as a browser could still hold one. */
function pendingClientCookie(clientId: string): string {
  return headersWithAuthoritativePendingClient(new Headers(), clientId).get("cookie")!;
}

/** The authorize URL the hosted login page sends a social sign-in back to. */
function authorizeURL(clientId: string): string {
  return `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&state=s`;
}

async function signInSocial(
  provider: string,
  callbackURL: string,
  extra: { cookie?: string; errorCallbackURL?: string } = {},
): Promise<Response> {
  return app.request(`/api/auth/sign-in/social`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(extra.cookie ? { Cookie: extra.cookie } : {}),
    },
    body: JSON.stringify({ provider, callbackURL, errorCallbackURL: extra.errorCallbackURL }),
  });
}

async function expectRefusal(res: Response, code: string): Promise<void> {
  expect(res.status).toBe(403);
  expect(((await res.json()) as { code?: string }).code).toBe(code);
}

async function clientIdOf(res: Response): Promise<string | null> {
  expect(res.status).toBe(200);
  const { url } = (await res.json()) as { url: string };
  return new URL(url).searchParams.get("client_id");
}

describe("OIDC per-space social auth — E2E (space-level clients)", () => {
  let resolves: SpiedSocialResolve[] = [];

  beforeEach(async () => {
    await truncateAll();
    _resetClientCache();
    _clearSocialCacheForTesting();
    resolves = [];
    _setSocialSpy((e) => resolves.push(e));
  });

  afterEach(() => {
    _setSocialSpy(null);
  });

  // ─── Button gating on login page ───────────────────────────────────────────

  it("login page hides both social buttons when no per-space row exists", async () => {
    const { clientId } = await setupSpaceClient({});
    const res = await app.request(
      `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('data-social-provider="google"');
    expect(html).not.toContain('data-social-provider="github"');
  });

  it("login page shows ONLY Google when only Google is configured", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await app.request(
      `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
    );
    const html = await res.text();
    expect(html).toContain('data-social-provider="google"');
    expect(html).not.toContain('data-social-provider="github"');
  });

  it("register page shows both buttons when both providers are configured", async () => {
    const { clientId } = await setupSpaceClient({ google: true, github: true });
    const res = await app.request(
      `/api/oauth/register?client_id=${encodeURIComponent(clientId)}&state=s`,
    );
    const html = await res.text();
    expect(html).toContain('data-social-provider="google"');
    expect(html).toContain('data-social-provider="github"');
  });

  it("never shows Microsoft to a space-level client, even when the instance offers it", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const html = await withEnv(
      { MICROSOFT_CLIENT_ID: "instance-microsoft-id", MICROSOFT_CLIENT_SECRET: "instance-secret" },
      async () =>
        (
          await app.request(`/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`)
        ).text(),
    );
    expect(html).toContain('data-social-provider="google"');
    expect(html).not.toContain('data-social-provider="microsoft"');
  });

  // ─── Credential injection ──────────────────────────────────────────────────

  it("runs a sign-in headed for a space client on the tenant's OAuth App, sent without any cookie", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await signInSocial("google", authorizeURL(clientId));
    expect(await clientIdOf(res)).toBe(TENANT_GOOGLE_CLIENT_ID);
    expect(resolves.filter((e) => e.provider === "google" && e.hit)).toHaveLength(1);
  });

  it("requests the space's stored scopes on top of the provider's defaults", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ google: true });
    const requested = async () => {
      const res = await signInSocial("google", authorizeURL(clientId));
      expect(res.status).toBe(200);
      const { url } = (await res.json()) as { url: string };
      return new URL(url).searchParams.get("scope")!.split(" ");
    };
    const defaults = await requested();
    expect(defaults).toContain("openid");

    const extra = "https://www.googleapis.com/auth/calendar.readonly";
    await upsertSocialProvider(spaceId, "google", {
      clientId: TENANT_GOOGLE_CLIENT_ID,
      clientSecret: TENANT_GOOGLE_SECRET,
      scopes: [extra],
    });
    expect(await requested()).toEqual([...defaults, extra]);
  });

  it("answers 503 — never the instance creds — when the tenant secret is under a missing kid", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ google: true });
    await db
      .update(spaceSocialProviders)
      .set({ clientSecretEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    const res = await signInSocial("google", authorizeURL(clientId));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code?: string }).code).toBe("encryption_key_unavailable");
  });

  it("does not consult the resolver for a platform destination, even with a space client's cookie", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    await signInSocial("google", "/", { cookie: pendingClientCookie(clientId) });
    expect(resolves).toEqual([]);
  });
});

/** GitHub's answers for a sign-in, recording the `client_id` its token endpoint received. */
function githubRecording(seen: { clientId: string | null }): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = request.url;
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      const raw = await request.text();
      seen.clientId =
        new URLSearchParams(raw).get("client_id") ??
        (JSON.parse(raw || "{}") as { client_id?: string }).client_id ??
        null;
      return Response.json({ access_token: "gho_test", token_type: "bearer", scope: "user:email" });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: 4242, login: "octo", name: "Octo", email: "octo@test.local" });
    }
    if (url === "https://api.github.com/user/emails") {
      return Response.json([
        { email: "octo@test.local", primary: true, verified: true, visibility: "public" },
      ]);
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as unknown as typeof fetch;
}

/** Play the provider's redirect back to BA for a sign-in `start` answered. */
async function callbackFor(start: Response, provider: string, cookie?: string): Promise<Response> {
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  const cookies = [
    ...start.headers.getSetCookie().map((c) => c.split(";")[0]),
    ...(cookie ? [cookie] : []),
  ].join("; ");
  return app.request(`/api/auth/callback/${provider}?code=abc&state=${state}`, {
    headers: { cookie: cookies },
  });
}

describe("OIDC per-space social auth — providers the space has not configured", () => {
  // The instance has its own OAuth Apps for both providers: the refusal must not lean on their absence.
  useAuthEnv({
    GOOGLE_CLIENT_ID: "instance-google-id",
    GOOGLE_CLIENT_SECRET: "instance-google-secret",
    GITHUB_CLIENT_ID: "instance-github-id",
    GITHUB_CLIENT_SECRET: "instance-github-secret",
    MICROSOFT_CLIENT_ID: "instance-microsoft-id",
    MICROSOFT_CLIENT_SECRET: "instance-microsoft-secret",
  });

  beforeEach(async () => {
    await truncateAll();
    _resetClientCache();
    _clearSocialCacheForTesting();
  });

  it("refuses Microsoft, which only the instance can configure, on a space flow", async () => {
    const { clientId } = await setupSpaceClient({ google: true, github: true });
    await expectRefusal(await signInSocial("microsoft", authorizeURL(clientId)), NOT_CONFIGURED);
    // The instance's Microsoft app still serves the dashboard.
    const platform = await signInSocial("microsoft", "/");
    expect(platform.status).toBe(200);
  });

  it("refuses a sign-in headed for a space client, sent without its cookie", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    await expectRefusal(await signInSocial("github", authorizeURL(clientId)), NOT_CONFIGURED);
  });

  it("refuses every provider when the space configured none", async () => {
    const { clientId } = await setupSpaceClient({});
    await expectRefusal(await signInSocial("google", authorizeURL(clientId)), NOT_CONFIGURED);
    await expectRefusal(await signInSocial("github", authorizeURL(clientId)), NOT_CONFIGURED);
  });

  it("refuses a provider whose stored secret cannot be decrypted", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ google: true });
    const [row] = await db
      .select({ secret: spaceSocialProviders.clientSecretEncrypted })
      .from(spaceSocialProviders)
      .where(eq(spaceSocialProviders.spaceId, spaceId));
    // Same key id, corrupt payload: the row reads as unconfigured, not as a missing key.
    const envelope = row!.secret.slice(0, row!.secret.lastIndexOf(":") + 1);
    await db
      .update(spaceSocialProviders)
      .set({ clientSecretEncrypted: `${envelope}${Buffer.alloc(40).toString("base64")}` })
      .where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    await expectRefusal(await signInSocial("google", authorizeURL(clientId)), NOT_CONFIGURED);
  });

  it("refuses an account link headed for a space client", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const member = await createTestContext({ orgSlug: "linker" });
    const res = await app.request(`/api/auth/link-social`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: member.cookie },
      body: JSON.stringify({ provider: "github", callbackURL: authorizeURL(clientId) }),
    });
    await expectRefusal(res, NOT_CONFIGURED);
  });

  it("gives an authorize destination naming no known client no tenant's creds", async () => {
    // Its callback is refused by the realm resolution and audience check (`social-callback-realm`).
    const noClient = await signInSocial("github", "/api/auth/oauth2/authorize?state=s");
    expect(await clientIdOf(noClient)).toBe("instance-github-id");
    const unknown = await signInSocial("github", authorizeURL("no-such-client"));
    expect(await clientIdOf(unknown)).toBe("instance-github-id");
  });

  it("leaves a provider Better Auth does not register to Better Auth", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await signInSocial("not-a-provider", authorizeURL(clientId));
    expect(res.status).toBe(404);
  });

  it("keeps the instance OAuth App for a platform destination carrying a space client's cookie", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await signInSocial("github", "/", { cookie: pendingClientCookie(clientId) });
    expect(await clientIdOf(res)).toBe("instance-github-id");
  });

  it("keeps the instance OAuth App for an org-level client", async () => {
    const { orgId } = await setupSpaceClient({});
    const orgClient = await createClient({
      level: "org",
      name: "Org Portal",
      redirectUris: ["https://acme.example.com/oauth/callback"],
      referencedOrgId: orgId,
    });
    const res = await signInSocial("github", authorizeURL(orgClient.clientId));
    expect(await clientIdOf(res)).toBe("instance-github-id");
  });

  it("exchanges the callback's code on the tenant's OAuth App, from the transaction alone", async () => {
    const { clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId));
    const seen = { clientId: null as string | null };
    const realFetch = globalThis.fetch;
    globalThis.fetch = githubRecording(seen);
    try {
      // A second tab's cookie for another client must not change the creds.
      const other = await setupSpaceClient({ github: "other-tenant-github-id" });
      await callbackFor(start, "github", pendingClientCookie(other.clientId));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen.clientId).toBe("tenant-github-id");
  });

  it("redirects the callback to the error page when the space's configuration went away mid-flow", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId), {
      errorCallbackURL: `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
    });
    await db.delete(spaceSocialProviders).where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    const res = await callbackFor(start, "github");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, "http://x.invalid");
    expect(location.pathname).toBe("/api/oauth/login");
    expect(location.searchParams.get("error")).toBe(NOT_CONFIGURED);
  });

  it("exchanges a platform transaction's code on the instance's OAuth App, space cookie or not", async () => {
    const { clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", "/", { cookie: pendingClientCookie(clientId) });
    const seen = { clientId: null as string | null };
    const realFetch = globalThis.fetch;
    globalThis.fetch = githubRecording(seen);
    try {
      await callbackFor(start, "github", pendingClientCookie(clientId));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen.clientId).toBe("instance-github-id");
  });

  it("answers 503 on the callback when the tenant secret went under a missing kid", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId));
    await db
      .update(spaceSocialProviders)
      .set({ clientSecretEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    const res = await callbackFor(start, "github");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code?: string }).code).toBe("encryption_key_unavailable");
  });

  it("refuses a state replayed on the callback of a provider the space has not configured", async () => {
    const { clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId));
    const res = await callbackFor(start, "google");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, "http://x.invalid");
    expect(location.searchParams.get("error")).toBe(NOT_CONFIGURED);
  });

  it("leaves a callback naming a provider Better Auth does not register to Better Auth", async () => {
    const { clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId));
    const res = await callbackFor(start, "not-a-provider");
    const location = new URL(res.headers.get("location") ?? "/", "http://x.invalid");
    expect(location.searchParams.get("error")).not.toBe(NOT_CONFIGURED);
  });

  it("redirects a refused callback to Better Auth's error page when the sign-in named none", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ github: true });
    const start = await signInSocial("github", authorizeURL(clientId));
    await db.delete(spaceSocialProviders).where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    const res = await callbackFor(start, "github");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, "http://x.invalid");
    expect(location.pathname).toBe("/api/auth/error");
    expect(location.searchParams.get("error")).toBe(NOT_CONFIGURED);
  });

  it("does not refuse an idToken sign-in for a provider the space has not configured", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await app.request(`/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "github",
        callbackURL: authorizeURL(clientId),
        idToken: { token: "not-a-real-id-token" },
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    expect(body.code).not.toBe(NOT_CONFIGURED);
  });

  it("words the refusal on the login page the callback redirects to", async () => {
    const { clientId } = await setupSpaceClient({ github: true });
    const res = await app.request(
      `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s&error=${NOT_CONFIGURED}`,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("n&#39;est pas configuré pour cet espace");
  });
});

describe("OIDC per-space social auth — an idToken sign-in on the instance's Google app", () => {
  useAuthEnv({
    GOOGLE_CLIENT_ID: "instance-google-id",
    GOOGLE_CLIENT_SECRET: "instance-google-secret",
  });

  const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
  let keys: Awaited<ReturnType<typeof generateKeyPair>>;
  let realFetch: typeof fetch;

  beforeEach(async () => {
    await truncateAll();
    _resetClientCache();
    _clearSocialCacheForTesting();
    keys = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-kid", alg: "RS256", use: "sig" };
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === GOOGLE_CERTS) return Response.json({ keys: [jwk] });
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** A Google ID token for `email`, issued to the instance's OAuth App. */
  async function googleIdToken(email: string): Promise<string> {
    return new SignJWT({ email, email_verified: true, name: "Someone" })
      .setProtectedHeader({ alg: "RS256", kid: "test-kid" })
      .setIssuer("https://accounts.google.com")
      .setAudience("instance-google-id")
      .setSubject(`google-${crypto.randomUUID()}`)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(keys.privateKey);
  }

  async function signInWithIdToken(email: string, callbackURL: string): Promise<Response> {
    return app.request(`/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "google",
        callbackURL,
        idToken: { token: await googleIdToken(email) },
      }),
    });
  }

  async function accountOf(realm: string): Promise<{ id: string; email: string }> {
    const id = `user-${crypto.randomUUID()}`;
    const email = `${id}@acme.test`;
    await db.insert(userTable).values({ id, email, name: "Holder", emailVerified: true, realm });
    return { id, email };
  }

  async function sessionsOf(userId: string): Promise<number> {
    return (await db.select().from(sessionTable).where(eq(sessionTable.userId, userId))).length;
  }

  it("signs in a platform account", async () => {
    const holder = await accountOf("platform");
    const res = await signInWithIdToken(holder.email, "/");
    expect(res.status).toBe(200);
    expect(await sessionsOf(holder.id)).toBe(1);
  });

  it("never signs in an account of a space, whatever destination it names", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ google: true });
    const holder = await accountOf(`end_user:${spaceId}`);
    for (const callbackURL of ["/", authorizeURL(clientId)]) {
      const res = await signInWithIdToken(holder.email, callbackURL);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe("signup_disabled");
    }
    expect(await sessionsOf(holder.id)).toBe(0);
  });
});
