// SPDX-License-Identifier: Apache-2.0

/**
 * Integration test for the OIDC module's auth strategy.
 *
 * Boots a test app with the real OIDC module loaded via `getTestApp({ modules })`.
 * The test mints ES256 JWTs against an in-process JWKS resolver, hits real
 * Appstrate routes, and asserts that:
 *   1. A valid JWT with matching `endUserId`/`spaceId` claims resolves
 *      through the strategy, populates `endUser` in request context, and
 *      reaches the route handler (200 response).
 *   2. An unknown `endUserId` claim → strategy returns null → falls through
 *      to core auth (401 without other credentials).
 *   3. A malformed `Bearer ey...` (valid structure, invalid signature) →
 *      null → falls through to core auth.
 *   4. An `Authorization: Bearer apst_...` header does NOT match this
 *      strategy (fast no-match path) so core API-key auth keeps working.
 *
 * This is the Stage 3 smoke test proving the full wiring chain:
 *     module → authStrategies() → test-app middleware → AuthResolution →
 *     c.set(endUser) → strict run-filter path.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import * as jose from "jose";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import type { MeConnectionSourceGroup } from "@appstrate/shared-types";
import { auditEvents, endUsers, integrationConnections, spaces } from "@appstrate/db/schema";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import { createTestUser, createTestOrg } from "../../../../../../test/helpers/auth.ts";
import { oidcEndUserProfiles } from "@appstrate/db/schema";
import { localIntegrationManifest } from "../../../../../../test/helpers/integration-manifests.ts";
import { seedPackage, seedSpacePackage } from "../../../../../../test/helpers/seed.ts";
import { prefixedId } from "@appstrate/db/ids";

let privateKey: jose.CryptoKey;
let kid: string;
let publicJwk: jose.JWK;
let app: Awaited<ReturnType<typeof import("../../../../../../test/helpers/app.ts").getTestApp>>;

async function createSigningKey() {
  const { publicKey, privateKey: priv } = await jose.generateKeyPair("ES256", {
    extractable: true,
  });
  privateKey = priv;
  const jwk = await jose.exportJWK(publicKey);
  kid = "oidc-test-key-1";
  jwk.kid = kid;
  jwk.alg = "ES256";
  jwk.use = "sig";
  publicJwk = jwk;
}

async function mintToken(payload: Record<string, unknown>) {
  // Real Better Auth tokens carry `iss = ${APP_URL}${basePath}` where
  // basePath is `/api/auth`. The production verifier in `enduser-token.ts`
  // matches against that shape; the test harness must mint tokens with the
  // same `iss` claim or it will exercise the wrong code path. Audience must
  // also be one the verifier accepts (APP_URL or APP_URL/api/auth) — C1 added
  // explicit `aud` verification for defense-in-depth.
  const issuer = `${process.env.APP_URL!}/api/auth`;
  return new jose.SignJWT(payload)
    .setProtectedHeader({ alg: "ES256", kid })
    .setIssuer(issuer)
    .setAudience(process.env.APP_URL!)
    .setIssuedAt()
    .setExpirationTime("2m")
    .setSubject(typeof payload.sub === "string" ? payload.sub : "auth_user_stage3")
    .sign(privateKey);
}

beforeAll(async () => {
  await createSigningKey();
  const { getTestApp } = await import("../../../../../../test/helpers/app.ts");
  const { default: oidcModule } = await import("../../../index.ts");
  // Serve the test public key as the JWKS. This bypasses the
  // `auth.api.getJwks()` path, which resolves against the Better Auth
  // singleton the preload built with a different key set, so tokens minted by
  // `mintToken()` below verify cleanly.
  const { overrideJwks } = await import("../../../services/enduser-token.ts");
  overrideJwks(async () => ({ keys: [publicJwk] }));
  app = getTestApp({ modules: [oidcModule] });
});

afterAll(async () => {
  const { overrideJwks } = await import("../../../services/enduser-token.ts");
  overrideJwks(null);
});

describe("OIDC auth strategy — end-to-end via getTestApp", () => {
  let orgId: string;
  let spaceId: string;
  let authUserId: string;
  let endUserId: string;

  beforeEach(async () => {
    await truncateAll();
    const { id: ownerId } = await createTestUser();
    const { org, defaultSpaceId } = await createTestOrg(ownerId, { slug: "oidcstrat" });
    orgId = org.id;
    spaceId = defaultSpaceId;

    // End-user auth identity (distinct from the owning member).
    const { id } = await createTestUser({
      email: "stage3@example.com",
      name: "Stage Three",
    });
    authUserId = id;

    endUserId = prefixedId("eu");
    await db.insert(endUsers).values({
      id: endUserId,
      spaceId,
      orgId,
      email: "stage3@example.com",
      name: "Stage Three",
    });
    await db.insert(oidcEndUserProfiles).values({
      endUserId,
      authUserId,
      emailVerified: true,
      status: "active",
    });
  });

  it("resolves a valid JWT to endUser context and reaches the route", async () => {
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      email: "stage3@example.com",
      name: "Stage Three",
      scope: "openid runs:read",
    });
    const res = await app.request(`/api/runs`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    // Strategy claimed the request, endUser context set, route reached.
    expect(res.status).toBe(200);
  });

  it("starts a listed renewal in an end user's pinned space with the token's own grants", async () => {
    const packageId = "@oidcstrat/reconnect";
    await seedPackage({
      id: packageId,
      orgId,
      homeSpaceId: spaceId,
      type: "integration",
      draftManifest: localIntegrationManifest({
        name: packageId,
        auths: { api: { type: "api_key" } },
      }),
    });
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: packageId,
        authKey: "api",
        accountId: "acct-listed",
        orgId,
        spaceId,
        endUserId,
        label: "Renewal",
        credentialsEncrypted: "fixture",
        scopesGranted: [],
      })
      .returning({ id: integrationConnections.id });
    // A token bound to the space lists only what the space runs.
    await seedSpacePackage(spaceId, packageId);
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      scope: "openid integrations:read integrations:connect",
    });
    const headers = { Authorization: `Bearer ${token}` };
    const list = await app.request("/api/me/connections", { headers });
    expect(list.status).toBe(200);
    const body = (await list.json()) as { data: MeConnectionSourceGroup[] };
    const listed = body.data
      .flatMap((g) => g.connections)
      .find((r) => r.connection_id === row!.id)!;
    expect(listed.reconnect_space_id).toBe(spaceId);
    expect(listed.allowed_actions).toContain("reconnect");
    const start = await app.request(`/api/integrations/${packageId}/auths/api/connect/session`, {
      method: "POST",
      headers: {
        ...headers,
        "X-Space-Id": listed.reconnect_space_id!,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ connection_id: listed.connection_id }),
    });
    expect(start.status).toBe(200);
  });

  for (const visibility of ["open", "closed", "private"] as const) {
    it(`an end-user token reaches its ${visibility} space without organization membership`, async () => {
      const scopedSpaceId = prefixedId("spc");
      await db.insert(spaces).values({ id: scopedSpaceId, orgId, name: visibility, visibility });
      await db.update(endUsers).set({ spaceId: scopedSpaceId }).where(eq(endUsers.id, endUserId));
      const token = await mintToken({
        sub: authUserId,
        actor_type: "end_user",
        end_user_id: endUserId,
        space_id: scopedSpaceId,
        scope: "openid runs:read",
      });
      expect(
        (
          await app.request("/api/runs", {
            headers: { Authorization: `Bearer ${token}`, "X-Space-Id": scopedSpaceId },
          })
        ).status,
      ).toBe(200);
      // Same signed token cannot select another space of the same org.
      expect(
        (
          await app.request("/api/runs", {
            headers: { Authorization: `Bearer ${token}`, "X-Space-Id": spaceId },
          })
        ).status,
      ).toBe(403);
    });
  }

  // RFC 9110 §11.4 — the auth-scheme is a case-insensitive token, so the
  // strategy's fast no-match path must not hinge on the exact bytes
  // `Bearer `. The JWT itself is case-sensitive and passes through verbatim.
  it("claims the request when the scheme is lowercase `bearer`", async () => {
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      email: "stage3@example.com",
      name: "Stage Three",
      scope: "openid runs:read",
    });
    const res = await app.request(`/api/runs`, {
      headers: {
        Authorization: `bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    expect(res.status).toBe(200);
  });

  it("rejects Appstrate-User under an OAuth (end-user token) auth method with 400", async () => {
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      email: "stage3@example.com",
      name: "Stage Three",
      scope: "openid runs:read",
    });
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
        "Appstrate-User": endUserId,
      },
    });
    // Impersonation via Appstrate-User is API-key-only; under any OAuth method
    // the central auth-conditional header guard rejects it (400) instead of
    // silently ignoring it — the drift this guard exists to prevent.
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("header_not_allowed");
  });

  it("falls through when the end-user claim is unknown", async () => {
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: "eu_does_not_exist",
      space_id: spaceId,
    });
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    // Strategy returned null → fell through to core auth → no session → 401.
    expect(res.status).toBe(401);
  });

  it("falls through when the JWT signature is invalid", async () => {
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: "Bearer eyJhbGciOiJFUzI1NiJ9.bogus.signature",
        "X-Space-Id": spaceId,
      },
    });
    expect(res.status).toBe(401);
  });

  it("ignores `Bearer apst_...` (API key) — fast no-match path", async () => {
    // The strategy must not shadow core API-key auth. An invalid apst_ key
    // should reach core's API-key path and come back as 401 from there,
    // not as a JWT verification error.
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: "Bearer apst_invalid_key_000000000000000000000000",
        "X-Space-Id": spaceId,
      },
    });
    expect(res.status).toBe(401);
  });

  it("rejects a spoofed X-Space-Id header when the JWT pinned a different space", async () => {
    // A1 — cross-space escalation guard. Holder of a valid JWT for
    // Space A must not be able to reach Space B (same org) by attaching a
    // spoofed `X-Space-Id: Space B` header. `requireSpaceContext()` pins
    // spaceId from the auth strategy first and rejects any header
    // that contradicts the pinned value.
    const { id: otherOwnerId } = await createTestUser();
    const { defaultSpaceId: otherSpaceId } = await createTestOrg(otherOwnerId, {
      slug: "escalateapp",
    });
    expect(otherSpaceId).not.toBe(spaceId);

    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId, // JWT legitimately scoped to Space A
    });
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": otherSpaceId, // spoof attempt: Space B
      },
    });
    expect(res.status).toBe(403);
  });

  it("accepts a matching X-Space-Id header when the JWT already pinned the space", async () => {
    // Regression guard for A1: the common case (satellite sends both
    // Authorization and X-Space-Id with matching values) must still reach
    // the route handler.
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      // `/api/runs` is used here as a convenient authenticated route — the
      // subject under test is app-context pinning. It enforces `runs:read`
      // like every other read route, so the token has to carry it.
      scope: "openid runs:read",
    });
    const res = await app.request(`/api/runs`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    expect(res.status).toBe(200);
  });

  it("rejects a token whose claim spaceId mismatches the end-user row", async () => {
    // Create a second app in the same org.
    const { id: otherOwnerId } = await createTestUser();
    const { defaultSpaceId: otherSpaceId } = await createTestOrg(otherOwnerId, {
      slug: "otherapp",
    });
    expect(otherSpaceId).not.toBe(spaceId);

    // Sanity: the end-user still belongs to the first app.
    const [row] = await db
      .select({ spaceId: endUsers.spaceId })
      .from(endUsers)
      .where(eq(endUsers.id, endUserId));
    expect(row!.spaceId).toBe(spaceId);

    // Token claims the end-user lives in otherSpace — strategy should refuse.
    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: otherSpaceId,
    });
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": otherSpaceId,
      },
    });
    // Strategy returned null (mismatch) → fell through → 401.
    expect(res.status).toBe(401);
  });

  it("rejects a token when the end-user is suspended", async () => {
    // Mark end-user as suspended in the OIDC profile.
    await db
      .update(oidcEndUserProfiles)
      .set({ status: "suspended" })
      .where(eq(oidcEndUserProfiles.endUserId, endUserId));

    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      email: "stage3@example.com",
    });
    const res = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    // Strategy returns null for non-active end-user → falls through → 401.
    expect(res.status).toBe(401);
  });

  it("rejects a token from a disabled OAuth client (via azp claim)", async () => {
    // Create a real OAuth client, then disable it. Tokens carrying its
    // client_id in the azp claim must be rejected by the strategy.
    const { createClient, updateClient } = await import("../../../services/oauth-admin.ts");

    const client = await createClient({
      level: "space",
      name: "Disabled Test Client",
      redirectUris: ["https://example.com/cb"],
      referencedSpaceId: spaceId,
    });

    // Mint a token with the azp claim matching the client.
    const token = await mintToken({
      sub: authUserId,
      azp: client.clientId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      // The subject under test is the azp/disabled-client check; `/api/runs`
      // is the probe route and enforces `runs:read`.
      scope: "openid runs:read",
    });

    // Token should work while client is active.
    const goodRes = await app.request(`/api/runs`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    expect(goodRes.status).toBe(200);

    // Disable the client.
    await updateClient(client.clientId, { disabled: true });

    // Same token should now be rejected.
    const badRes = await app.request(`/api/end-users/${endUserId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    expect(badRes.status).toBe(401);
  });

  it("resolves a dashboard_user token to a dashboard session (no endUser)", async () => {
    // Dashboard tokens carry actor_type: "dashboard_user" with org_id +
    // org_role. The strategy resolves them to a normal admin session, NOT
    // an end-user session.
    const { organizationMembers } = await import("@appstrate/db/schema");

    // The authUserId created in beforeEach is not an org member — we need
    // to add them to the org for the dashboard strategy to resolve.
    await db.insert(organizationMembers).values({
      userId: authUserId,
      orgId,
      role: "admin",
    });

    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      name: "Stage Three",
      scope: "openid",
    });

    // Hit an org-scoped route (not space-scoped). The org listing answers to
    // any authenticated caller, and a delegate sees the org it is bound to.
    const res = await app.request("/api/orgs", {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const listed = (await res.json()) as { data: Array<{ id: string }> };
    expect(listed.data.map((o) => o.id)).toEqual([orgId]);

    // NOT `/api/profile`: the identity record is first-party, and a dashboard
    // token is a third-party delegate. A client granted `profile` reads those
    // claims from the OIDC module's own `/api/auth/oauth2/userinfo`.
    const profile = await app.request("/api/profile", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(profile.status).toBe(403);
  });

  it("a dashboard token without the scope is refused on an org-PATH route", async () => {
    // `/api/orgs/:orgId/*` skips `requireOrgContext`, so `orgPathContext`
    // stands in for the pipeline's permission step. It derives for this caller
    // (`deferOrgResolution`-shaped: an org role, no membership of its own) but
    // applies `scopeCeiling`, so a token that asked for `openid` only holds
    // nothing — the same answer it gets on a header-scoped route.
    const { organizationMembers } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role: "admin" });

    const identityOnly = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid profile email",
    });
    const denied = await app.request(`/api/orgs/${orgId}/access-grants`, {
      headers: { Authorization: `Bearer ${identityOnly}` },
    });
    expect(denied.status).toBe(403);
  });

  it("a token pinned to org A is refused on org B's path", async () => {
    // `orgPathContext` must never overwrite a strategy-pinned org, for the
    // reason `requireOrgContext` refuses a mismatched `X-Org-Id`: the holder is
    // a member of both, and the token's consent scope is org A.
    const { organizationMembers, organizations } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role: "admin" });
    const [orgB] = await db
      .insert(organizations)
      .values({ name: "Pinned Other", slug: "pinned-other-org", createdBy: authUserId })
      .returning({ id: organizations.id });
    await db
      .insert(organizationMembers)
      .values({ userId: authUserId, orgId: orgB!.id, role: "owner" });

    const pinnedToA = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid org:settings",
    });

    const crossOrg = await app.request(`/api/orgs/${orgB!.id}/settings`, {
      headers: { Authorization: `Bearer ${pinnedToA}` },
    });
    expect(crossOrg.status).toBe(403);

    // Control: the SAME token on its own org passes, so the 403 is the pin and
    // not the scope or the route.
    const ownOrg = await app.request(`/api/orgs/${orgId}/settings`, {
      headers: { Authorization: `Bearer ${pinnedToA}` },
    });
    expect(ownOrg.status).toBe(200);
  });

  it("a dashboard token with identity-only scopes reaches no space-level route", async () => {
    // The token resolves an org role but asks for nothing beyond identity, so
    // `scopesToPermissions` returns an EMPTY set. That empty set is the
    // ceiling, and it has to be written as one: skipped, the space slice
    // `requireSpaceContext` adds later would arrive unceilinged and hand an
    // `openid`-only token the admin preset's full run of the space.
    const { organizationMembers } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role: "admin" });

    const identityOnly = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid profile email",
    });
    const denied = await app.request("/api/agents", {
      headers: { Authorization: `Bearer ${identityOnly}`, "X-Space-Id": spaceId },
    });
    expect(denied.status).toBe(403);

    // Control: the same token, the same route, one requested scope.
    const withScope = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid agents:read",
    });
    const allowed = await app.request("/api/agents", {
      headers: { Authorization: `Bearer ${withScope}`, "X-Space-Id": spaceId },
    });
    expect(allowed.status).toBe(200);
  });

  it("a dashboard token for a guest reaches a space only through an explicit row", async () => {
    // RBAC spec §7.2: the token's ceiling is its scope claim, the org slice
    // comes from the subject's org role, and the SPACE slice is resolved per
    // request from the subject's membership. A `guest` is implicit nowhere —
    // not even in the default space.
    const { organizationMembers, spaceMembers } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role: "guest" });

    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "guest",
      email: "stage3@example.com",
      scope: "openid agents:read agents:run",
    });
    const headers = { Authorization: `Bearer ${token}`, "X-Space-Id": spaceId };

    const denied = await app.request("/api/agents", { headers });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("not_a_space_member");

    // One `viewer` row later, the SAME token reads the space — and still
    // cannot run, because `viewer` does not hold `agents:run` however broad
    // the scope claim was.
    await db.insert(spaceMembers).values({ spaceId, userId: authUserId, presetRole: "viewer" });

    expect((await app.request("/api/agents", { headers })).status).toBe(200);

    const { seedPackage, seedSpacePackage } =
      await import("../../../../../../test/helpers/seed.ts");
    await seedPackage({ orgId, id: "@oidc/agent", type: "agent" });
    await seedSpacePackage(spaceId, "@oidc/agent");
    const ran = await app.request("/api/agents/@oidc/agent/run", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    expect(ran.status).toBe(403);
    expect(((await ran.json()) as { detail: string }).detail).toContain("agents:run");
  });

  it("a scope beyond the member's role opens nothing, one within it does", async () => {
    const { organizationMembers, spaceMembers } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role: "guest" });
    await db.insert(spaceMembers).values({ spaceId, userId: authUserId, presetRole: "viewer" });
    const { createClient } = await import("../../../services/oauth-admin.ts");
    const client = await createClient({
      level: "org",
      name: "Internal tool",
      redirectUris: ["https://example.com/cb"],
      referencedOrgId: orgId,
      scopes: ["openid", "schedules:read", "end-users:write"],
    });
    const token = await mintToken({
      sub: authUserId,
      azp: client.clientId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "guest",
      email: "stage3@example.com",
      scope: "openid schedules:read end-users:write",
    });
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-Space-Id": spaceId,
      "Content-Type": "application/json",
    };
    const createEndUser = () =>
      app.request("/api/end-users", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Created by a client" }),
      });

    expect((await app.request("/api/schedules", { headers })).status).toBe(200);
    expect((await createEndUser()).status).toBe(403);

    // The same token, once the member's role in the space carries the permission.
    await db
      .update(spaceMembers)
      .set({ presetRole: "builder" })
      .where(eq(spaceMembers.userId, authUserId));
    const created = await createEndUser();
    expect(created.status).toBe(201);

    // The trail names the member as the actor, and the client that acted for them.
    const { id } = (await created.json()) as { id: string };
    const [event] = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, id));
    expect(event).toMatchObject({
      actorType: "user",
      actorId: authUserId,
      after: { oauthClientId: client.clientId },
    });
  });

  it("ignores a spoofed X-Org-Id header when the JWT pinned a different org", async () => {
    // Cross-org escalation guard. A user who is a member of orgs X and Y
    // holds a dashboard token scoped to org X (consent only granted there).
    // Sending the token with `X-Org-Id: Y` must NOT grant access to Y —
    // the token's `org_id` claim wins, the header is silently ignored.
    // Invariant: orgId pinned by the auth strategy is authoritative.
    const { organizationMembers, spaces } = await import("@appstrate/db/schema");

    // Make authUserId a member of the original org (X) as admin.
    await db.insert(organizationMembers).values({
      userId: authUserId,
      orgId,
      role: "admin",
    });

    // Create a second org (Y) where the same user is also a member.
    const { id: otherOwnerId } = await createTestUser();
    const { org: otherOrg, defaultSpaceId: otherSpaceId } = await createTestOrg(otherOwnerId, {
      slug: "crossorg",
    });
    await db.insert(organizationMembers).values({
      userId: authUserId,
      orgId: otherOrg.id,
      role: "admin",
    });
    expect(otherOrg.id).not.toBe(orgId);

    // Token scoped to org X. `spaces:read` is requested so the token can
    // reach the guarded `GET /api/spaces` probe below (dashboard perms =
    // requested-scope ∩ role-ceiling; admin's ceiling allows it). The spoof
    // guard under test is orthogonal to the resource scope.
    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid spaces:read",
    });

    // Send token + X-Org-Id: Y (spoof attempt). Hit an org-scoped route that
    // reads c.get("orgId") so we can observe which org actually resolved.
    const res = await app.request("/api/spaces", {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Org-Id": otherOrg.id,
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    // Must list spaces of org X (token scope), NOT org Y (spoofed header).
    const ids = body.data.map((a) => a.id);
    expect(ids).toContain(spaceId);
    expect(ids).not.toContain(otherSpaceId);

    void spaces;
  });

  it("rejects a dashboard_user token when user is no longer an org member", async () => {
    // Token was minted when user was a member, but membership was revoked.
    // The strategy re-verifies membership from the DB and rejects.
    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
    });

    // authUserId is NOT a member of orgId (no membership row inserted).
    const res = await app.request("/api/profile", {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    // Strategy returns null (membership check fails) → 401.
    expect(res.status).toBe(401);
  });

  // -------------------------------------------------------------------------
  // `files:read` over OIDC
  //
  // The file read routes are gated on `files:read`. An OIDC token's
  // permissions are derived from its SCOPES, so the scope has to be in the
  // requestable vocabulary (`getAppstrateScopes()`, which also feeds
  // discovery `scopes_supported`) or every OIDC
  // caller loses file access outright — including `start_run`'s
  // file enrichment, which is best-effort and would silently return an
  // EMPTY list rather than an error.
  // -------------------------------------------------------------------------

  /**
   * Publish an `agent_output` document on a fresh run, attributed to the
   * principal that will read it. `files:read` alone reaches the caller's OWN
   * runs; an actor-less run would be visible to `runs:read-all` holders only.
   */
  async function seedRunFile(attribution: {
    userId: string | null;
    endUserId: string | null;
  }): Promise<{
    runId: string;
    docId: string;
  }> {
    const { runs } = await import("@appstrate/db/schema");
    const { createFileFromStream } = await import("../../../../../services/files.ts");
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(runs).values({
      id: runId,
      orgId,
      spaceId,
      status: "success",
      ...attribution,
    });
    const { row } = await createFileFromStream({ orgId, spaceId }, runId, attribution, null, {
      name: "deliverable.txt",
      mime: "text/plain",
      body: new Blob([new TextEncoder().encode("oidc deliverable")]).stream(),
    });
    return { runId, docId: row.id };
  }

  async function addDashboardMembership(role: "admin" | "member" = "admin"): Promise<void> {
    const { organizationMembers } = await import("@appstrate/db/schema");
    await db.insert(organizationMembers).values({ userId: authUserId, orgId, role });
  }

  it("dashboard token carrying files:read reads its own run's file", async () => {
    await addDashboardMembership();
    const { docId } = await seedRunFile({ userId: authUserId, endUserId: null });

    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid files:read",
    });
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-Space-Id": spaceId,
    };

    const list = await app.request("/api/files", { headers });
    expect(list.status).toBe(200);
    const body = (await list.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((d) => d.id)).toContain(docId);

    const one = await app.request(`/api/files/${docId}`, { headers });
    expect(one.status).toBe(200);

    const content = await app.request(`/api/files/${docId}/content`, { headers });
    expect(content.status).toBe(200);
    expect(await content.text()).toBe("oidc deliverable");
  });

  it("dashboard token without files:read is refused on every read route", async () => {
    await addDashboardMembership();
    const { docId } = await seedRunFile({ userId: authUserId, endUserId: null });

    // A token that requested a DIFFERENT, legitimate scope: the caller is a
    // real org admin (whose role grants `files:read`), so only the token's
    // scope set stands between it and the files — which is exactly the
    // property the gate is supposed to have.
    const token = await mintToken({
      sub: authUserId,
      actor_type: "dashboard_user",
      org_id: orgId,
      org_role: "admin",
      email: "stage3@example.com",
      scope: "openid runs:read",
    });
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-Space-Id": spaceId,
    };

    for (const path of ["/api/files", `/api/files/${docId}`, `/api/files/${docId}/content`]) {
      const res = await app.request(path, { headers });
      expect(res.status).toBe(403);
    }
  });

  it("end-user token carrying files:read reads its own run's file", async () => {
    const { docId } = await seedRunFile({ userId: null, endUserId });

    const token = await mintToken({
      sub: authUserId,
      actor_type: "end_user",
      end_user_id: endUserId,
      space_id: spaceId,
      email: "stage3@example.com",
      scope: "openid runs:read files:read",
    });
    const res = await app.request(`/api/files/${docId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Space-Id": spaceId,
      },
    });
    expect(res.status).toBe(200);
  });
  /**
   * `DELETE /api/me/connections/:id` is authorized by ownership, not a role
   * grant, so the token's scope claim is the only cap on it (RBAC spec §7.2).
   */
  async function seedOwnedConnection(): Promise<string> {
    await seedPackage({ id: "@oidcstrat/svc", orgId, type: "integration", source: "local" });
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: "@oidcstrat/svc",
        authKey: "primary",
        accountId: "acct-oidc",
        label: "Connexion 1",
        orgId,
        spaceId,
        userId: authUserId,
        credentialsEncrypted: "x",
        scopesGranted: [],
      })
      .returning({ id: integrationConnections.id });
    return row!.id;
  }

  async function connectionExists(connectionId: string): Promise<boolean> {
    const rows = await db
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId));
    return rows.length === 1;
  }

  for (const [scope, status, kept] of [
    ["openid integrations:read integrations:connect", 403, true],
    ["openid integrations:disconnect", 204, false],
  ] as const) {
    it(`dashboard token with "${scope}" deleting its own connection: ${status}`, async () => {
      await addDashboardMembership();
      const connectionId = await seedOwnedConnection();
      const token = await mintToken({
        sub: authUserId,
        actor_type: "dashboard_user",
        org_id: orgId,
        org_role: "admin",
        email: "stage3@example.com",
        scope,
      });
      const res = await app.request(`/api/me/connections/${connectionId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(status);
      expect(await connectionExists(connectionId)).toBe(kept);
    });
  }
});
