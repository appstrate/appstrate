// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `/api/oauth/clients*` admin routes — polymorphic.
 *
 * Covers CRUD + rotate + cross-org isolation + 404 handling for both
 * `dashboard` and `end_user` client types.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { getTestApp } from "../../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../../test/helpers/db.ts";
import {
  createTestContext,
  createTestUser,
  memberContext,
  authHeaders,
  enableDashboardSso,
  type TestContext,
} from "../../../../../../test/helpers/auth.ts";
import { seedSpace } from "../../../../../../test/helpers/seed.ts";
import oidcModule from "../../../index.ts";
import {
  oauthClient,
  oauthAccessToken,
  oauthRefreshToken,
  oauthConsent,
  spaces,
  auditEvents,
} from "@appstrate/db/schema";

const app = getTestApp({ modules: [oidcModule] });

function spaceLevelBody(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return {
    level: "space" as const,
    name: "Acme Portal",
    redirectUris: ["https://acme.example.com/oauth/callback"],
    referencedSpaceId: ctx.defaultSpaceId,
    ...overrides,
  };
}

function orgLevelBody(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return {
    level: "org" as const,
    name: "Acme Admin",
    redirectUris: ["https://acme.example.com/oauth/callback"],
    referencedOrgId: ctx.orgId,
    ...overrides,
  };
}

describe("OAuth clients admin routes (polymorphic)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "oauthroutes" });
    // These tests predate the per-org dashboardSsoEnabled gate and cover
    // admin CRUD mechanics for both levels. Enable the flag so org-level
    // creation / patch / rotate aren't blocked — gate behavior itself is
    // covered in oauth-dashboard-sso-gate.test.ts.
    await enableDashboardSso(ctx.orgId);
  });

  it("POST creates an end_user client and returns the plaintext secret once", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      clientId: string;
      clientSecret: string;
      level: string;
      referencedSpaceId: string | null;
      referencedOrgId: string | null;
      redirectUris: string[];
    };
    expect(body.clientId).toStartWith("oauth_");
    expect(body.clientSecret.length).toBeGreaterThan(20);
    expect(body.level).toBe("space");
    expect(body.referencedSpaceId).toBe(ctx.defaultSpaceId);
    expect(body.referencedOrgId).toBeNull();
    expect(body.redirectUris).toEqual(["https://acme.example.com/oauth/callback"]);

    const [row] = await db
      .select()
      .from(oauthClient)
      .where(eq(oauthClient.clientId, body.clientId));
    expect(row).toBeDefined();
    expect(row!.clientSecret).not.toBe(body.clientSecret);
    expect(row!.clientSecret?.length).toBe(64);
  });

  it("does not reveal another member's personal space through client creation", async () => {
    const member = await memberContext(ctx, "member");
    const { ensurePersonalSpaceFor } =
      await import("../../../../../../test/helpers/personal-space.ts");
    const personal = await ensurePersonalSpaceFor(ctx.orgId, member.user.id);
    const response = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { referencedSpaceId: personal.id })),
    });
    expect(response.status).toBe(404);
    const absent = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, { referencedSpaceId: `spc_${crypto.randomUUID()}` }),
      ),
    });
    expect(absent.status).toBe(response.status);
    expect(await absent.json()).toMatchObject({ detail: "Space not found" });
    expect(await response.json()).toMatchObject({ detail: "Space not found" });
  });

  it("POST creates a dashboard client pinned to the current org", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx)),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      level: string;
      referencedOrgId: string | null;
      referencedSpaceId: string | null;
      allowSignup: boolean;
      signupRole: string;
    };
    expect(body.level).toBe("org");
    expect(body.referencedOrgId).toBe(ctx.orgId);
    expect(body.referencedSpaceId).toBeNull();
    // Defaults when signup policy is not specified.
    expect(body.allowSignup).toBe(false);
    expect(body.signupRole).toBe("member");
  });

  it("POST accepts org-level signup policy fields on create", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx, { allowSignup: true, signupRole: "admin" })),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { allowSignup: boolean; signupRole: string };
    expect(body.allowSignup).toBe(true);
    expect(body.signupRole).toBe("admin");
  });

  it("POST rejects signupRole=owner at the Zod boundary (400)", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx, { allowSignup: true, signupRole: "owner" })),
    });
    expect(res.status).toBe(400);
  });

  it("POST rejects signupRole on space-level clients (400)", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { signupRole: "admin" })),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH updates allowSignup + signupRole on an org-level client", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx)),
    });
    const created = (await createRes.json()) as { clientId: string };
    const patchRes = await app.request(`/api/oauth/clients/${created.clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        allowSignup: true,
        signupRole: "guest",
        signupSpaceAssignments: [{ spaceId: ctx.defaultSpaceId, preset_role: "viewer" }],
      }),
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as {
      allowSignup: boolean;
      signupRole: string;
      signupSpaceAssignments: unknown[];
    };
    expect(updated.allowSignup).toBe(true);
    expect(updated.signupRole).toBe("guest");
    expect(updated.signupSpaceAssignments).toEqual([
      { spaceId: ctx.defaultSpaceId, preset_role: "viewer" },
    ]);

    // The audit trail names the assignment with camelCase keys (carve-out 4m), not the body's.
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.resourceId, created.clientId),
          eq(auditEvents.action, "oauth_client.updated"),
        ),
      );
    expect(audit!.after).toEqual({
      allowSignup: true,
      signupRole: "guest",
      signupSpaceAssignments: [
        { spaceId: ctx.defaultSpaceId, presetRole: "viewer", customRoleId: null },
      ],
    });
  });

  it("POST defaults allowSignup=false on space-level create (secure-by-default)", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { allowSignup: boolean };
    expect(body.allowSignup).toBe(false);
  });

  it("POST accepts allowSignup=true on space-level create", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { allowSignup: true })),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { allowSignup: boolean };
    expect(body.allowSignup).toBe(true);
  });

  it("PATCH flips allowSignup on a space-level client", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const created = (await createRes.json()) as {
      clientId: string;
      allowSignup: boolean;
    };
    expect(created.allowSignup).toBe(false);
    const patchRes = await app.request(`/api/oauth/clients/${created.clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ allowSignup: true }),
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as { allowSignup: boolean };
    expect(updated.allowSignup).toBe(true);
  });

  it("PATCH rejects signupRole on a space-level client (400)", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const created = (await createRes.json()) as { clientId: string };
    const patchRes = await app.request(`/api/oauth/clients/${created.clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ signupRole: "admin" }),
    });
    expect(patchRes.status).toBe(400);
  });

  it("POST rejects dashboard client for a different org (403)", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx, { referencedOrgId: crypto.randomUUID() })),
    });
    expect(res.status).toBe(403);
  });

  it("POST rejects end_user client for an app the org does not own (404)", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { referencedSpaceId: other.defaultSpaceId })),
    });
    expect(res.status).toBe(404);
  });

  it("POST rejects invalid redirect URIs", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { redirectUris: ["not-a-url"] })),
    });
    expect(res.status).toBe(400);
  });

  const blockedRedirectUris: Array<[string, string]> = [
    ["javascript scheme", "javascript:alert(1)"],
    ["data scheme", "data:text/html,<script>alert(1)</script>"],
    ["file scheme", "file:///etc/passwd"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ["RFC1918 10/8", "http://10.0.0.1/callback"],
    ["RFC1918 192.168/16", "http://192.168.1.1/callback"],
    ["public http host", "http://satellite.example.com/callback"],
  ];
  for (const [label, uri] of blockedRedirectUris) {
    it(`POST rejects blocked redirect URI (${label})`, async () => {
      const res = await app.request("/api/oauth/clients", {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(spaceLevelBody(ctx, { redirectUris: [uri] })),
      });
      expect(res.status).toBe(400);
    });
  }

  it("POST accepts https redirect URI on a public host", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, {
          redirectUris: ["https://satellite.example.com/oauth/callback"],
        }),
      ),
    });
    expect(res.status).toBe(201);
  });

  // #1012: the admin path used to accept `http://` only for the two literals
  // `localhost` / `127.0.0.1`, and only when the platform itself ran on a
  // localhost APP_URL. It now applies the same RFC 8252 §7.3 loopback test as
  // the Dynamic Client Registration path, in every environment — so the whole
  // loopback family registers through the dashboard route.
  for (const redirectUri of [
    "http://localhost:5173/auth/callback",
    "http://127.0.0.1:63785/auth/callback",
    "http://[::1]:54321/auth/callback",
    "http://127.5.6.7/auth/callback",
  ]) {
    it(`POST accepts the loopback redirect URI ${redirectUri}`, async () => {
      const res = await app.request("/api/oauth/clients", {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(spaceLevelBody(ctx, { redirectUris: [redirectUri] })),
      });
      expect(res.status).toBe(201);
    });
  }

  it("POST still rejects a plain http redirect URI on a non-loopback host", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, { redirectUris: ["http://satellite.example.com/cb"] }),
      ),
    });
    expect(res.status).toBe(400);
  });

  it("POST rejects scopes outside the Appstrate scopes whitelist", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, { scopes: ["openid", "profile", "email", "superadmin:*"] }),
      ),
    });
    expect(res.status).toBe(400);
  });

  it("POST accepts the full Appstrate scopes vocabulary", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, {
          scopes: ["openid", "profile", "email", "offline_access", "runs:read"],
        }),
      ),
    });
    expect(res.status).toBe(201);
  });

  it("POST rejects missing name", async () => {
    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { name: undefined })),
    });
    expect(res.status).toBe(400);
  });

  it("POST refuses a client pinned to a PERSONAL space (409)", async () => {
    // A client is an automation identity that outlives the session which
    // registered it; a personal space belongs to one member and is removed when
    // they leave (RBAC spec §3.6). Same reasoning as `POST /api/api-keys`, and
    // a 409 for the same reason: only that space's owner reaches it at all.
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      visibility: "private",
      ownerUserId: ctx.user.id,
    });

    const res = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { referencedSpaceId: personal.id })),
    });
    expect(res.status, await res.clone().text()).toBe(409);
    expect((await res.json()) as { code: string }).toMatchObject({
      code: "personal_space_takes_no_oauth_clients",
    });
  });

  it("GET /api/oauth/clients enumerates TEAM spaces only", async () => {
    // The listing joins every space of the org to find space-level clients, so
    // it named a member's personal space to every other administrator. No
    // client can be registered in one any more (the 409 above), which is why
    // the state is built by making the space personal AFTER the fact — a
    // backstop is only tested by producing what it guards against.
    const side = await seedSpace({ orgId: ctx.orgId, name: "Side", visibility: "private" });
    const created = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { name: "Hidden", referencedSpaceId: side.id })),
    });
    expect(created.status, await created.clone().text()).toBe(201);

    const departed = await createTestUser();
    await db.update(spaces).set({ ownerUserId: departed.id }).where(eq(spaces.id, side.id));

    const res = await app.request("/api/oauth/clients", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { name: string | null }[] };
    expect(body.data.map((c) => c.name)).not.toContain("Hidden");
  });

  it("GET /api/oauth/clients lists every client visible to the org", async () => {
    await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { name: "EndUser One" })),
    });
    await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(orgLevelBody(ctx, { name: "Dashboard One" })),
    });

    const res = await app.request("/api/oauth/clients", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { name: string | null; level: string }[];
    };
    expect(body.data.length).toBe(2);
    const names = body.data.map((c) => c.name).sort();
    expect(names).toEqual(["Dashboard One", "EndUser One"]);
  });

  it("GET /api/oauth/clients/:id returns a single client without the secret", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const created = (await createRes.json()) as { clientId: string };

    const res = await app.request(`/api/oauth/clients/${created.clientId}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.clientId).toBe(created.clientId);
    expect(body.clientSecret).toBeUndefined();
  });

  it("GET /api/oauth/clients/:id returns 404 for unknown id", async () => {
    const res = await app.request("/api/oauth/clients/oauth_nope", { headers: authHeaders(ctx) });
    expect(res.status).toBe(404);
  });

  it("GET /api/oauth/scopes answers the list envelope", async () => {
    const res = await app.request("/api/oauth/scopes", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: string[]; hasMore: boolean };
    expect(body.object).toBe("list");
    expect(body.hasMore).toBe(false);
    expect(body.data).toContain("openid");
    expect(body.data).toContain("schedules:read");
  });

  it("GET /api/oauth/scopes?level= answers what a client of that level may register", async () => {
    const scopesOf = async (level: string) => {
      const res = await app.request(`/api/oauth/scopes?level=${level}`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: string[] }).data;
    };
    expect(await scopesOf("org")).toContain("schedules:read");
    expect(await scopesOf("org")).not.toContain("oauth-clients:write");
    expect(await scopesOf("space")).toContain("credential-proxy:call-own");
    expect(await scopesOf("space")).not.toContain("schedules:read");

    const unknown = await app.request("/api/oauth/scopes?level=instance", {
      headers: authHeaders(ctx),
    });
    expect(unknown.status).toBe(400);
  });

  it("PATCH updates scopes", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { scopes: ["openid", "profile", "email"] })),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const res = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        scopes: ["openid", "profile", "email", "agents:read", "agents:run"],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scopes: string[] };
    expect(body.scopes.sort()).toEqual(
      ["openid", "profile", "email", "agents:read", "agents:run"].sort(),
    );
  });

  it("PATCH rejects scopes outside the Appstrate scopes whitelist", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const res = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        scopes: ["openid", "profile", "email", "superadmin:*"],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH updates redirectUris, disabled, and isFirstParty", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const res = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        redirectUris: ["https://new.example.com/cb", "https://other.example.com/cb"],
        disabled: true,
        isFirstParty: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      redirectUris: string[];
      disabled: boolean;
      isFirstParty: boolean;
    };
    expect(body.redirectUris).toEqual([
      "https://new.example.com/cb",
      "https://other.example.com/cb",
    ]);
    expect(body.disabled).toBe(true);
    expect(body.isFirstParty).toBe(true);
  });

  it("POST /rotate returns a new plaintext secret and updates the hash", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const first = (await createRes.json()) as { clientId: string; clientSecret: string };

    const [beforeRow] = await db
      .select({ secret: oauthClient.clientSecret })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, first.clientId));

    const res = await app.request(`/api/oauth/clients/${first.clientId}/rotate`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const rotated = (await res.json()) as { clientSecret: string; clientId: string };
    expect(rotated.clientId).toBe(first.clientId);
    expect(rotated.clientSecret).not.toBe(first.clientSecret);

    const [afterRow] = await db
      .select({ secret: oauthClient.clientSecret })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, first.clientId));
    expect(afterRow!.secret).not.toBe(beforeRow!.secret);
    expect(afterRow!.secret).not.toBe(rotated.clientSecret);
  });

  it("DELETE removes the client and returns 204", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const del = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);

    const rows = await db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId));
    expect(rows.length).toBe(0);

    const get404 = await app.request(`/api/oauth/clients/${clientId}`, {
      headers: authHeaders(ctx),
    });
    expect(get404.status).toBe(404);
  });

  it("DELETE cascades child tokens + consent rows", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, {
          name: "Used client",
          redirectUris: ["https://c.example.com/cb"],
        }),
      ),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const now = new Date();
    await db.insert(oauthRefreshToken).values({
      id: "rt_test_1",
      token: "rt_token_1",
      clientId,
      userId: ctx.user.id,
      scopes: ["openid"],
      createdAt: now,
    });
    await db.insert(oauthAccessToken).values({
      id: "at_test_1",
      token: "at_token_1",
      clientId,
      userId: ctx.user.id,
      refreshId: "rt_test_1",
      scopes: ["openid"],
      createdAt: now,
    });
    await db.insert(oauthConsent).values({
      id: "cs_test_1",
      clientId,
      userId: ctx.user.id,
      scopes: ["openid"],
      createdAt: now,
      updatedAt: now,
    });

    const del = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);

    expect(
      (await db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId))).length,
    ).toBe(0);
    expect(
      (await db.select().from(oauthAccessToken).where(eq(oauthAccessToken.clientId, clientId)))
        .length,
    ).toBe(0);
    expect(
      (await db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, clientId)))
        .length,
    ).toBe(0);
    expect(
      (await db.select().from(oauthConsent).where(eq(oauthConsent.clientId, clientId))).length,
    ).toBe(0);
  });

  it("isolates clients per org", async () => {
    const otherCtx = await createTestContext({ orgSlug: "otherapp" });
    await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx, { name: "Org A client" })),
    });
    await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(otherCtx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(otherCtx, { name: "Org B client" })),
    });

    const listA = await app.request("/api/oauth/clients", { headers: authHeaders(ctx) });
    const listB = await app.request("/api/oauth/clients", { headers: authHeaders(otherCtx) });
    const bodyA = (await listA.json()) as { data: { name: string | null }[] };
    const bodyB = (await listB.json()) as { data: { name: string | null }[] };
    expect(bodyA.data.map((c) => c.name)).toEqual(["Org A client"]);
    expect(bodyB.data.map((c) => c.name)).toEqual(["Org B client"]);
  });

  // ── Logout route ──────────────────────────────────────────────────────────

  it("GET /api/oauth/logout redirects to / when no client_id or redirect_uri", async () => {
    const res = await app.request("/api/oauth/logout", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).toContain("better-auth.session_token=;");
  });

  it("GET /api/oauth/logout validates against postLogoutRedirectUris", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, {
          postLogoutRedirectUris: ["https://portal.example.com/"],
        }),
      ),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    // Registered post-logout URI should redirect
    const goodRes = await app.request(
      `/api/oauth/logout?client_id=${clientId}&post_logout_redirect_uri=${encodeURIComponent("https://portal.example.com/")}`,
      { redirect: "manual" },
    );
    expect(goodRes.status).toBe(302);
    expect(goodRes.headers.get("location")).toBe("https://portal.example.com/");

    // Unregistered URI should fall back to /
    const badRes = await app.request(
      `/api/oauth/logout?client_id=${clientId}&post_logout_redirect_uri=${encodeURIComponent("https://evil.example.com/phish")}`,
      { redirect: "manual" },
    );
    expect(badRes.status).toBe(302);
    expect(badRes.headers.get("location")).toBe("/");
  });

  it("GET /api/oauth/logout does not redirect to a redirect_uri that is not a post-logout URI", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };

    const res = await app.request(
      `/api/oauth/logout?client_id=${clientId}&post_logout_redirect_uri=${encodeURIComponent("https://acme.example.com/oauth/callback")}`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  // Anyone can register such a client: its URIs must not make this public route an open redirect.
  it("GET /api/oauth/logout never redirects for a client that registered itself", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(
        spaceLevelBody(ctx, { postLogoutRedirectUris: ["https://portal.example.com/"] }),
      ),
    });
    const { clientId } = (await createRes.json()) as { clientId: string };
    await db
      .update(oauthClient)
      .set({ selfService: true })
      .where(eq(oauthClient.clientId, clientId));

    const res = await app.request(
      `/api/oauth/logout?client_id=${clientId}&post_logout_redirect_uri=${encodeURIComponent("https://portal.example.com/")}`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  it("GET /api/oauth/logout falls back to / when post_logout_redirect_uri sent without client_id", async () => {
    const res = await app.request(
      `/api/oauth/logout?post_logout_redirect_uri=${encodeURIComponent("https://portal.example.com/")}`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  // ── PATCH atomicity + isFirstParty auth ───────────────────────────────────

  it("PATCH updates a single field without affecting others", async () => {
    const createRes = await app.request("/api/oauth/clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(spaceLevelBody(ctx)),
    });
    const { clientId, redirectUris } = (await createRes.json()) as {
      clientId: string;
      redirectUris: string[];
    };

    // Only update disabled, leaving redirectUris and isFirstParty untouched
    const patchRes = await app.request(`/api/oauth/clients/${clientId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const body = (await patchRes.json()) as {
      disabled: boolean;
      isFirstParty: boolean;
      redirectUris: string[];
    };
    expect(body.disabled).toBe(true);
    expect(body.isFirstParty).toBe(false);
    expect(body.redirectUris).toEqual(redirectUris);
  });
});
