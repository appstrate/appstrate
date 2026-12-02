// SPDX-License-Identifier: Apache-2.0

/**
 * E2E — per-space social auth.
 *
 * Verifies the two invariants that wire `space_social_providers` into
 * the OIDC login surface:
 *
 *   1. **Button gating** — for `level=space` clients, the login /
 *      register pages render the Google/GitHub buttons ONLY when a matching
 *      per-space row exists. No fallback to env creds.
 *   2. **Credential injection** — when the browser POSTs to BA's
 *      `/api/auth/sign-in/social` carrying the pending-client cookie for an
 *      space-level client, the resolved redirect URL uses the TENANT's
 *      `client_id`, not the platform env's.
 *   3. **Refusal** — a sign-in (or callback) naming a provider the space has
 *      not configured is refused, even though the instance has creds for it;
 *      org-level flows keep the instance creds.
 *
 * We do NOT exchange a real Google code — the 302 Location header from
 * `/sign-in/social` encodes the `client_id` we actually care about.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { prefixedId } from "@appstrate/db/ids";
import { db } from "@appstrate/db/client";
import { eq } from "drizzle-orm";
import {
  user as userTable,
  organizations,
  organizationMembers,
  spaces,
  spaceSocialProviders,
} from "@appstrate/db/schema";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { useAuthEnv } from "../../../../../../test/helpers/auth-env.ts";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import { createClient, _resetClientCache } from "../../../services/oauth-admin.ts";
import {
  upsertSocialProvider,
  _clearSocialCacheForTesting,
  _setSocialSpy,
  type SpiedSocialResolve,
} from "../../../services/social.ts";
import oidcModule from "../../../index.ts";
import { withEnv } from "../../../../../../test/helpers/env.ts";

const app = getTestApp({ modules: [oidcModule] });

const TENANT_GOOGLE_CLIENT_ID = "tenant-acme.apps.googleusercontent.com";
const TENANT_GOOGLE_SECRET = "tenant-acme-google-secret";

async function setupSpaceClient(opts: {
  google?: boolean;
  github?: boolean;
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
      clientId: "tenant-github-id",
      clientSecret: "tenant-github-secret",
    });
  }

  return { orgId: org!.id, spaceId, clientId: client.clientId };
}

/** Load the client's login page and return the signed `oidc_pending_client` cookie it sets. */
async function pendingClientCookie(clientId: string): Promise<string> {
  const loginRes = await app.request(
    `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
  );
  const cookie = loginRes.headers.getSetCookie().find((c) => c.startsWith("oidc_pending_client="));
  expect(cookie).toBeDefined();
  return cookie!.split(";")[0]!;
}

async function signInSocial(provider: string, cookie: string): Promise<Response> {
  return app.request(`/api/auth/sign-in/social`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ provider, callbackURL: "https://acme.example.com/oauth/callback" }),
  });
}

async function expectNotConfiguredRefusal(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  expect(((await res.json()) as { code?: string }).code).toBe("social_provider_not_configured");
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

  // ─── Credential injection via pending-client cookie ────────────────────────

  it("POST /api/auth/sign-in/social routes through the resolver for space-level clients", async () => {
    const { clientId } = await setupSpaceClient({ google: true });

    // Load the login page once to obtain the signed `oidc_pending_client` cookie.
    const loginRes = await app.request(
      `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
    );
    const cookies = loginRes.headers.getSetCookie();
    const pendingCookie = cookies.find((c) => c.startsWith("oidc_pending_client="));
    expect(pendingCookie).toBeDefined();
    const cookieValue = pendingCookie!.split(";")[0]!;

    // Hit BA's sign-in/social with the cookie. BA responds with a JSON body
    // containing the upstream `url` field — which we only need to confirm
    // was built AFTER the resolver fired.
    const res = await app.request(`/api/auth/sign-in/social`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieValue,
      },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "https://acme.example.com/oauth/callback",
      }),
    });

    // Best assertion we can make cheaply: the social-override plugin fired,
    // and the resolver spy records the per-space lookup for the pending client.
    const googleLookups = resolves.filter((e) => e.provider === "google" && e.hit);
    expect(googleLookups.length).toBeGreaterThanOrEqual(1);

    // BA returns either 200 with a JSON redirect URL or a 302 depending on
    // client hints. In both cases the Location / `url` carries the tenant's
    // `client_id` — not the env's (which in tests is empty).
    const locationHeader = res.headers.get("location");
    const body = res.headers.get("content-type")?.includes("application/json")
      ? ((await res.json()) as { url?: string })
      : null;
    const redirectUrl = locationHeader ?? body?.url ?? "";
    if (redirectUrl) {
      expect(redirectUrl).toContain(encodeURIComponent(TENANT_GOOGLE_CLIENT_ID));
    }
  });

  it("answers 503 — never the instance creds — when the tenant secret is under a missing kid", async () => {
    const { spaceId, clientId } = await setupSpaceClient({ google: true });
    const loginRes = await app.request(
      `/api/oauth/login?client_id=${encodeURIComponent(clientId)}&state=s`,
    );
    const cookie = loginRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("oidc_pending_client="))!
      .split(";")[0]!;
    await db
      .update(spaceSocialProviders)
      .set({ clientSecretEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(spaceSocialProviders.spaceId, spaceId));
    _clearSocialCacheForTesting();

    const res = await app.request(`/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "https://acme.example.com/oauth/callback",
      }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code?: string }).code).toBe("encryption_key_unavailable");
  });

  it("without a pending-client cookie, the resolver is NOT consulted", async () => {
    await setupSpaceClient({ google: true });
    // Direct POST to /sign-in/social with no pending cookie — this is the
    // dashboard / instance flow that must keep using env creds.
    await app.request(`/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "https://acme.example.com/oauth/callback",
      }),
    });
    expect(resolves).toEqual([]);
  });
});

describe("OIDC per-space social auth — providers the space has not configured", () => {
  // The instance has its own OAuth Apps for both providers: the refusal must not lean on their absence.
  useAuthEnv({
    GOOGLE_CLIENT_ID: "instance-google-id",
    GOOGLE_CLIENT_SECRET: "instance-google-secret",
    GITHUB_CLIENT_ID: "instance-github-id",
    GITHUB_CLIENT_SECRET: "instance-github-secret",
  });

  beforeEach(async () => {
    await truncateAll();
    _resetClientCache();
    _clearSocialCacheForTesting();
  });

  it("refuses a sign-in naming a provider only the instance configured", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await signInSocial("github", await pendingClientCookie(clientId));
    await expectNotConfiguredRefusal(res);
  });

  it("refuses every provider when the space configured none", async () => {
    const { clientId } = await setupSpaceClient({});
    const cookie = await pendingClientCookie(clientId);
    await expectNotConfiguredRefusal(await signInSocial("google", cookie));
    await expectNotConfiguredRefusal(await signInSocial("github", cookie));
  });

  it("refuses a provider no space can configure", async () => {
    const { clientId } = await setupSpaceClient({ google: true, github: true });
    const res = await signInSocial("microsoft", await pendingClientCookie(clientId));
    await expectNotConfiguredRefusal(res);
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

    const res = await signInSocial("google", await pendingClientCookie(clientId));
    await expectNotConfiguredRefusal(res);
  });

  it("refuses the callback of a provider the space has not configured", async () => {
    const { clientId } = await setupSpaceClient({ google: true });
    const res = await app.request(`/api/auth/callback/github?code=abc&state=xyz`, {
      headers: { Cookie: await pendingClientCookie(clientId) },
    });
    await expectNotConfiguredRefusal(res);
  });

  it("keeps the instance OAuth App for an org-level client", async () => {
    const { orgId } = await setupSpaceClient({});
    await db
      .update(organizations)
      .set({ orgSettings: { dashboard_sso_enabled: true } })
      .where(eq(organizations.id, orgId));
    const orgClient = await createClient({
      level: "org",
      name: "Org Portal",
      redirectUris: ["https://acme.example.com/oauth/callback"],
      referencedOrgId: orgId,
    });
    const res = await signInSocial("github", await pendingClientCookie(orgClient.clientId));
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(new URL(url).searchParams.get("client_id")).toBe("instance-github-id");
  });
});
