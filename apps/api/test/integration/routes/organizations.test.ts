// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, and } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  createTestUser,
  createTestContext,
  createTestOrg,
  addOrgMember,
  authHeaders,
  orgOnlyHeaders,
} from "../../helpers/auth.ts";
import { createInvitation } from "../../../src/services/invitations.ts";
import {
  seedApiKey,
  seedInvitation,
  seedPackage,
  seedRun,
  seedSchedule,
  seedSpace,
  seedSpaceMember,
} from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { orgPermissions } from "../../../src/lib/permissions.ts";
import { assertDbHas, assertDbMissing, expectProblem } from "../../helpers/assertions.ts";
import {
  organizations,
  orgInvitations,
  organizationMembers,
  auditEvents,
  apiKeys,
  notifications,
  runReads,
  schedules,
  spaceMembers,
  spaces,
  connectionRequestRecipients,
  connectionRequests,
  integrationScopeSets,
} from "@appstrate/db/schema";
import { CURRENT_API_VERSION } from "../../../src/lib/api-versions.ts";
import { getOrgSettings, provisionMember } from "../../../src/services/organizations.ts";
import { recordAudit } from "../../../src/services/audit.ts";
import { getPackage } from "../../../src/services/package-catalog.ts";
import { resolveAgentRunVersion } from "../../../src/services/agent-version-resolver.ts";

const app = getTestApp();

describe("Organizations API", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  describe("GET /api/orgs", () => {
    it("returns user organizations", async () => {
      const ctx = await createTestContext({ orgName: "My Org" });

      const res = await app.request("/api/orgs", {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toBeArray();
      expect(body.data.length).toBeGreaterThanOrEqual(1);
      const org = body.data.find((o: { id: string }) => o.id === ctx.orgId);
      expect(org).toBeDefined();
      expect(org.name).toBe("My Org");
      expect(org.role).toBe("owner");
    });

    it("returns empty list for new user without orgs", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        headers: { Cookie: testUser.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toBeArray();
      expect(body.data).toHaveLength(0);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/orgs");
      expect(res.status).toBe(401);
    });

    it("lists oldest membership first, and a rename does not move an organization", async () => {
      const ctx = await createTestContext({ orgName: "Alpha" });
      const { org: beta } = await createTestOrg(ctx.user.id, { name: "Beta" });
      const { org: gamma } = await createTestOrg(ctx.user.id, { name: "Gamma" });
      // Gamma is the oldest membership although its row was written last, so
      // the expected order is not the insertion order an unordered scan returns.
      // Each membership gets its own instant: two written in one millisecond
      // tie, and the route then orders them by organization id.
      const joined = {
        [gamma.id]: "2020-01-01",
        [ctx.orgId]: "2021-01-01",
        [beta.id]: "2022-01-01",
      };
      for (const [orgId, day] of Object.entries(joined)) {
        await db
          .update(organizationMembers)
          .set({ joinedAt: new Date(`${day}T00:00:00Z`) })
          .where(eq(organizationMembers.orgId, orgId));
      }
      const listed = async () => {
        const res = await app.request("/api/orgs", { headers: { Cookie: ctx.cookie } });
        return ((await res.json()) as { data: { id: string }[] }).data.map((o) => o.id);
      };
      expect(await listed()).toEqual([gamma.id, ctx.orgId, beta.id]);

      const renamed = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Alpha renamed" }),
      });
      expect(renamed.status).toBe(200);
      expect(await listed()).toEqual([gamma.id, ctx.orgId, beta.id]);
    });

    // RBAC spec §6.5 — each item carries the caller's ORG-LEVEL effective set
    // in that org, so the SPA never re-derives anything from `role`.
    describe("permissions", () => {
      async function permissionsFor(
        role: "owner" | "admin" | "member" | "guest",
      ): Promise<string[]> {
        const ctx = await createTestContext({ orgSlug: `perms-${role}` });
        let cookie = ctx.cookie;
        if (role !== "owner") {
          const other = await createTestUser({ email: `perms-${role}@test.com` });
          await addOrgMember(ctx.orgId, other.id, role);
          cookie = other.cookie;
        }
        const res = await app.request("/api/orgs", { headers: { Cookie: cookie } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { data: { id: string; permissions: string[] }[] };
        return body.data.find((o) => o.id === ctx.orgId)!.permissions;
      }

      it("gives an owner the org-level set including org:delete", async () => {
        const perms = await permissionsFor("owner");
        expect(perms).toContain("org:delete");
        expect(perms).toContain("members:invite");
        // Space-level strings never appear on an org listing item.
        expect(perms).not.toContain("agents:read");
      });

      it("gives a member reads but not member administration", async () => {
        const perms = await permissionsFor("member");
        expect(perms).toContain("org:read");
        expect(perms).toContain("members:read");
        expect(perms).not.toContain("members:invite");
        expect(perms).not.toContain("org:delete");
      });

      it("gives a guest no view of the org directory", async () => {
        const perms = await permissionsFor("guest");
        expect(perms).toContain("org:read");
        expect(perms).toContain("spaces:read");
        expect(perms).not.toContain("members:read");
      });

      it("narrows an API key's item to the key's own scopes", async () => {
        const ctx = await createTestContext({ orgSlug: "perms-apikey" });
        const key = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          // `agents:read` is space-level and `spaces:read` org-level: only the
          // second can survive the org half, which is what makes this
          // assertion discriminate between "ceiling applied" and "role set".
          scopes: ["agents:read", "spaces:read"],
        });

        const res = await app.request("/api/orgs", {
          headers: { Authorization: `Bearer ${key.rawKey}` },
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as { data: { permissions: string[] }[] };
        expect(body.data).toHaveLength(1);
        expect(body.data[0]!.permissions).toEqual(["spaces:read"]);
      });
    });
  });

  describe("POST /api/orgs", () => {
    it("creates a new organization", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: {
          Cookie: testUser.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "New Org", slug: "new-org" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.name).toBe("New Org");
      expect(body.slug).toBe("new-org");
      expect(body.role).toBe("owner");

      // Verify org exists in DB
      await assertDbHas(organizations, eq(organizations.slug, "new-org"));
    });

    it("gives the new organization a starter agent whose published version runs (#1789)", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: { Cookie: testUser.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Starter Org", slug: "starter-org" }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };

      const agent = await getPackage("@starter-org/hello-world", body.id);
      expect(agent).not.toBeNull();
      const resolved = await resolveAgentRunVersion(agent!, undefined);
      expect(resolved.overrideVersionLabel).toBe("1.0.0");
    });

    it("answers one concurrent create with the documented slug_taken problem", async () => {
      const user = await createTestUser();
      const create = () =>
        app.request("/api/orgs", {
          method: "POST",
          headers: { Cookie: user.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Concurrent", slug: "concurrent-slug" }),
        });
      const replies = await Promise.all([create(), create()]);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(await replies.find((r) => r.status === 400)!.json()).toMatchObject({
        code: "slug_taken",
        status: 400,
      });
    });

    it("rejects duplicate slug with 400", async () => {
      await createTestContext({ orgSlug: "taken-slug" });
      const otherUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: {
          Cookie: otherUser.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Another Org", slug: "taken-slug" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe("slug_taken");
    });

    // An org's slug scopes its own uploads: `appstrate` would own every system
    // package (`isOwnedByOrg`), `inline` could publish into the namespace of
    // inline runs' shadow packages.
    for (const slug of ["appstrate", "inline"]) {
      it(`refuses the platform-reserved slug '${slug}' with 400 slug_reserved`, async () => {
        const testUser = await createTestUser();

        const res = await app.request("/api/orgs", {
          method: "POST",
          headers: { Cookie: testUser.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Squatter", slug }),
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as any;
        expect(body.code).toBe("slug_reserved");
        await assertDbMissing(organizations, eq(organizations.slug, slug));
      });
    }

    it("refuses a slug with an organization id's shape with 400 slug_reserved", async () => {
      const testUser = await createTestUser();
      const slug = "6f1c2b9e-3d4a-4f5b-8c7d-0e1f2a3b4c5d";

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: { Cookie: testUser.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Lookalike", slug }),
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe("slug_reserved");
      await assertDbMissing(organizations, eq(organizations.slug, slug));
    });

    it("refuses a reserved slug derived from the name, not only an explicit one", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: { Cookie: testUser.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Inline" }),
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe("slug_reserved");
      await assertDbMissing(organizations, eq(organizations.slug, "inline"));
    });

    it("pins api_version in settings at creation", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: {
          Cookie: testUser.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Pinned Org", slug: "pinned-org" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;

      const settings = await getOrgSettings(body.id);
      expect(settings.api_version).toBe(CURRENT_API_VERSION);
    });

    it("rejects missing name", async () => {
      const testUser = await createTestUser();

      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: {
          Cookie: testUser.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "" }),
      });

      expect(res.status).toBe(400);
    });

    describe("AUTH_DISABLE_ORG_CREATION (issue #228)", () => {
      // Each test toggles env on entry, restores on exit. Reset cache so
      // the per-request `getEnv()` lookup in the route handler picks up
      // the change without rebuilding the full BA singleton.
      const SNAPSHOT = {
        AUTH_DISABLE_ORG_CREATION: process.env.AUTH_DISABLE_ORG_CREATION,
        AUTH_PLATFORM_ADMIN_EMAILS: process.env.AUTH_PLATFORM_ADMIN_EMAILS,
      };
      const reset = async () => {
        const { _resetCacheForTesting } = await import("@appstrate/env");
        _resetCacheForTesting();
      };
      // What the SPA reads to decide whether to show the creation form: it
      // must agree with what the POST beside it answers.
      const profileSaysCanCreate = async (cookie: string) => {
        const res = await app.request("/api/profile", { headers: { Cookie: cookie } });
        return ((await res.json()) as { can_create_org: boolean }).can_create_org;
      };

      it("blocks non-admin signups from creating an org", async () => {
        const testUser = await createTestUser({ email: "regular@test.com" });
        process.env.AUTH_DISABLE_ORG_CREATION = "true";
        await reset();
        try {
          const res = await app.request("/api/orgs", {
            method: "POST",
            headers: { Cookie: testUser.cookie, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Blocked Org", slug: "blocked-org" }),
          });
          expect(res.status).toBe(403);
          expect(((await res.json()) as { code?: string }).code).toBe("org_creation_disabled");
          expect(await profileSaysCanCreate(testUser.cookie)).toBe(false);
        } finally {
          for (const [k, v] of Object.entries(SNAPSHOT)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
          await reset();
        }
      });

      it("allows platform admins to create orgs even when locked down", async () => {
        const adminEmail = "admin@example.com";
        const adminUser = await createTestUser({ email: adminEmail });
        process.env.AUTH_DISABLE_ORG_CREATION = "true";
        process.env.AUTH_PLATFORM_ADMIN_EMAILS = adminEmail;
        await reset();
        try {
          const res = await app.request("/api/orgs", {
            method: "POST",
            headers: { Cookie: adminUser.cookie, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Admin Org", slug: "admin-org" }),
          });
          expect(res.status).toBe(201);
          expect(await profileSaysCanCreate(adminUser.cookie)).toBe(true);
        } finally {
          for (const [k, v] of Object.entries(SNAPSHOT)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
          await reset();
        }
      });
    });
  });

  describe("GET /api/orgs/:orgId (org detail)", () => {
    it("returns org details for member", async () => {
      const ctx = await createTestContext();

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.id).toBe(ctx.orgId);
      expect(body.members).toBeArray();
      expect(body.members).toHaveLength(1); // owner
    });

    it("includes multiple members", async () => {
      const ctx = await createTestContext();
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.members).toHaveLength(2);
    });

    it("rejects non-member access with 403", async () => {
      const ctx = await createTestContext();
      const outsider = await createTestUser();

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: outsider.cookie },
      });

      expect(res.status).toBe(403);
    });

    it("answers a non-UUID org id exactly as an unknown one (#1969)", async () => {
      const ctx = await createTestContext();
      const problem = async (path: string) => {
        const { code, detail, title } = await expectProblem(
          await app.request(path, { headers: { Cookie: ctx.cookie } }),
          403,
        );
        return { code, detail, title };
      };

      expect(await problem("/api/orgs/members/settings")).toEqual(
        await problem(`/api/orgs/${crypto.randomUUID()}/settings`),
      );
    });

    it("exposes storage usage with a null limit when no quota is configured (issue #945)", async () => {
      const ctx = await createTestContext();
      // Simulate stored files by bumping the transactional byte counter.
      await db
        .update(organizations)
        .set({ filesBytesUsed: 2048 })
        .where(eq(organizations.id, ctx.orgId));

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.storage).toEqual({
        used_bytes: 2048,
        limit_bytes: null,
        effective_limit_bytes: null,
      });
    });

    it("surfaces a per-org limit override as both limit_bytes and effective_limit_bytes", async () => {
      const ctx = await createTestContext();
      await db
        .update(organizations)
        .set({ filesBytesUsed: 100, filesBytesLimit: 4096 })
        .where(eq(organizations.id, ctx.orgId));

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      // Override wins over any env quota; both fields report it (no env quota set here).
      expect(body.storage).toEqual({
        used_bytes: 100,
        limit_bytes: 4096,
        effective_limit_bytes: 4096,
      });
    });

    it("reports the env quota as effective_limit_bytes (override unset) when ORG_STORAGE_QUOTA_BYTES is set (issue #945)", async () => {
      const ctx = await createTestContext();
      await db
        .update(organizations)
        .set({ filesBytesUsed: 500 })
        .where(eq(organizations.id, ctx.orgId));

      const snapshot = process.env.ORG_STORAGE_QUOTA_BYTES;
      const { _resetCacheForTesting } = await import("@appstrate/env");
      process.env.ORG_STORAGE_QUOTA_BYTES = "10000";
      _resetCacheForTesting();
      try {
        const res = await app.request(`/api/orgs/${ctx.orgId}`, {
          headers: { Cookie: ctx.cookie },
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        // No per-org override → limit_bytes null; the env quota is the effective limit.
        expect(body.storage).toEqual({
          used_bytes: 500,
          limit_bytes: null,
          effective_limit_bytes: 10000,
        });
      } finally {
        if (snapshot === undefined) delete process.env.ORG_STORAGE_QUOTA_BYTES;
        else process.env.ORG_STORAGE_QUOTA_BYTES = snapshot;
        _resetCacheForTesting();
      }
    });
  });

  describe("PATCH /api/orgs/:orgId", () => {
    it("refuses renaming the slug to a platform-reserved one", async () => {
      const ctx = await createTestContext({ orgSlug: "would-be-inline" });

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "inline" }),
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe("slug_reserved");
      await assertDbHas(organizations, eq(organizations.slug, "would-be-inline"));
    });

    it("returns the bare OrgDetail (same serializer as GET /api/orgs/:orgId)", async () => {
      const ctx = await createTestContext({ orgSlug: "renameorg" });

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed Org" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.id).toBe(ctx.orgId);
      expect(body.name).toBe("Renamed Org");
      expect(body.members).toBeArray();
      expect(body.members).toHaveLength(1);
      expect(body.invitations).toBeArray();
      // No serializer drift: the divergent pre-#657 shape is gone.
      expect(body).not.toHaveProperty("created_by");
      expect(body).not.toHaveProperty("updatedAt");
    });

    describe("appearance", () => {
      /** A WebP whose first chunk is a `VP8X` header naming its canvas, padded to `length` bytes. */
      const webpIcon = (width: number, height: number, length = 0) => {
        const u24 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
        const u32 = (n: number) => [...u24(n), (n >>> 24) & 0xff];
        const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
        const payload = [0, 0, 0, 0, ...u24(width - 1), ...u24(height - 1)];
        const bytes = [
          ...ascii("RIFF"),
          ...u32(4 + 8 + payload.length),
          ...ascii("WEBPVP8X"),
          ...u32(payload.length),
          ...payload,
        ];
        while (bytes.length < length) bytes.push(0);
        return `data:image/webp;base64,${btoa(String.fromCharCode(...bytes))}`;
      };

      /** A PNG: its signature and an `IHDR` chunk naming its size, padded to `length` bytes. */
      const pngIcon = (width: number, height: number, length = 0) => {
        const u32 = (n: number) => [
          (n >>> 24) & 0xff,
          (n >>> 16) & 0xff,
          (n >>> 8) & 0xff,
          n & 0xff,
        ];
        const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
        const bytes = [
          ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          ...u32(13),
          ...ascii("IHDR"),
          ...u32(width),
          ...u32(height),
          ...[8, 6, 0, 0, 0],
          ...u32(0),
        ];
        while (bytes.length < length) bytes.push(0);
        return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
      };

      const patchOrg = (headers: Record<string, string>, orgId: string, body: unknown) =>
        app.request(`/api/orgs/${orgId}`, {
          method: "PATCH",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const stored = async (orgId: string) => {
        const [org] = await db
          .select({ icon: organizations.icon, color: organizations.color })
          .from(organizations)
          .where(eq(organizations.id, orgId));
        return org;
      };

      it("writes each icon form and a colour, read back on every org read", async () => {
        const ctx = await createTestContext({ orgSlug: "appearance-org" });
        const owner = authHeaders(ctx);

        for (const icon of ["lucide:tractor", "emoji:🚜", webpIcon(64, 64), pngIcon(64, 64)]) {
          const res = await patchOrg(owner, ctx.orgId, { icon, color: "emerald" });
          expect(res.status, await res.clone().text()).toBe(200);
          expect(await res.json()).toMatchObject({ icon, color: "emerald" });

          const detail = await app.request(`/api/orgs/${ctx.orgId}`, { headers: owner });
          expect(await detail.json()).toMatchObject({ icon, color: "emerald" });

          const listed = (await (
            await app.request("/api/orgs", { headers: { Cookie: ctx.cookie } })
          ).json()) as { data: Array<Record<string, unknown>> };
          expect(listed.data.find((o) => o.id === ctx.orgId)).toMatchObject({
            icon,
            color: "emerald",
          });

          const mine = (await (
            await app.request("/api/me/orgs", { headers: { Cookie: ctx.cookie } })
          ).json()) as { data: Array<Record<string, unknown>> };
          expect(mine.data.find((o) => o.id === ctx.orgId)).toMatchObject({
            icon,
            color: "emerald",
          });
        }
      });

      it("stores an emoji in its RGI form, as a picker's near miss is corrected", async () => {
        const ctx = await createTestContext({ orgSlug: "rgi-appearance-org" });
        const owner = authHeaders(ctx);
        // Emojibase's 👍️ carries a U+FE0F that 👍 does not take; ❤ lacks the one it needs.
        for (const [sent, kept] of [
          ["emoji:\u{1F44D}\uFE0F", "emoji:\u{1F44D}"],
          ["emoji:\u2764", "emoji:\u2764\uFE0F"],
        ] as const) {
          const res = await patchOrg(owner, ctx.orgId, { icon: sent });
          expect(res.status, await res.clone().text()).toBe(200);
          expect(await res.json()).toMatchObject({ icon: kept });
          expect((await stored(ctx.orgId))?.icon).toBe(kept);
          const detail = await app.request(`/api/orgs/${ctx.orgId}`, { headers: owner });
          expect(await detail.json()).toMatchObject({ icon: kept });
        }
      });

      it("emits a null icon and colour when none is set", async () => {
        const ctx = await createTestContext({ orgSlug: "plain-appearance-org" });
        const detail = await app.request(`/api/orgs/${ctx.orgId}`, { headers: authHeaders(ctx) });
        expect(await detail.json()).toMatchObject({ icon: null, color: null });
      });

      it("leaves an absent field unchanged and clears a null one", async () => {
        const ctx = await createTestContext({ orgSlug: "clear-appearance-org" });
        const owner = authHeaders(ctx);
        await patchOrg(owner, ctx.orgId, { icon: "emoji:🧠", color: "neutral" });

        expect((await patchOrg(owner, ctx.orgId, { name: "Renamed" })).status).toBe(200);
        expect(await stored(ctx.orgId)).toEqual({ icon: "emoji:🧠", color: "neutral" });

        expect((await patchOrg(owner, ctx.orgId, { color: null })).status).toBe(200);
        expect(await stored(ctx.orgId)).toEqual({ icon: "emoji:🧠", color: null });

        const cleared = await patchOrg(owner, ctx.orgId, { icon: null });
        expect(await cleared.json()).toMatchObject({ icon: null, color: null });
        expect(await stored(ctx.orgId)).toEqual({ icon: null, color: null });
      });

      it("refuses an icon or a colour outside the grammar", async () => {
        const ctx = await createTestContext({ orgSlug: "bad-appearance-org" });
        const owner = authHeaders(ctx);
        const pngSignatureOnly = `data:image/png;base64,${btoa("\x89PNG\r\n\x1a\n")}`;
        for (const body of [
          { icon: "emoji:A" },
          { icon: "emoji:🧠🚜" },
          { icon: "emoji:" },
          { icon: "🧠" },
          { icon: "lucide:Bot" },
          { icon: "logos:slack-icon" },
          { icon: "https://example.com/icon.png" },
          { icon: pngSignatureOnly },
          { icon: webpIcon(64, 64, 13_000) },
          { icon: webpIcon(257, 64) },
          { icon: pngIcon(64, 64, 13_000) },
          { icon: pngIcon(257, 64) },
          { icon: pngIcon(64, 300) },
          { icon: pngIcon(64, 64).replace("image/png", "image/webp") },
          { icon: `data:image/jpeg;base64,${btoa("\xff\xd8\xff")}` },
          { icon: { kind: "emoji", emoji: "🧠" } },
          { color: "#ff0000" },
          { color: "red" },
          { color: "Blue" },
          { logo: null },
        ]) {
          const res = await patchOrg(owner, ctx.orgId, body);
          expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
        }
        expect(await stored(ctx.orgId)).toEqual({ icon: null, color: null });
      });

      it("403s a role without org:update, an admin included", async () => {
        const ctx = await createTestContext({ orgSlug: "admin-appearance-org" });
        const admin = await createTestUser();
        await addOrgMember(ctx.orgId, admin.id, "admin");
        const headers = { Cookie: admin.cookie, "X-Org-Id": ctx.orgId };

        expect((await patchOrg(headers, ctx.orgId, { icon: "emoji:🚜" })).status).toBe(403);
        expect((await patchOrg(headers, ctx.orgId, { color: "rose" })).status).toBe(403);
        expect(await stored(ctx.orgId)).toEqual({ icon: null, color: null });
      });

      it("audits an image icon by its digest, never its bytes", async () => {
        const ctx = await createTestContext({ orgSlug: "audit-appearance-org" });
        const icon = webpIcon(128, 128);
        const res = await patchOrg(authHeaders(ctx), ctx.orgId, { icon, color: "violet" });
        expect(res.status).toBe(200);

        const rows = await db
          .select({ after: auditEvents.after })
          .from(auditEvents)
          .where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.updated")));
        expect(rows).toHaveLength(1);
        const digest = new Bun.CryptoHasher("sha256").update(icon).digest("hex").slice(0, 16);
        expect(rows[0]!.after).toEqual({ icon: `sha256:${digest}`, color: "violet" });
        expect(JSON.stringify(rows[0]!.after)).not.toContain("data:");

        const png = pngIcon(32, 32);
        expect((await patchOrg(authHeaders(ctx), ctx.orgId, { icon: png })).status).toBe(200);
        const all = await db
          .select({ after: auditEvents.after })
          .from(auditEvents)
          .where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.updated")));
        const pngDigest = new Bun.CryptoHasher("sha256").update(png).digest("hex").slice(0, 16);
        expect(all.map((row) => row.after)).toContainEqual({ icon: `sha256:${pngDigest}` });
        expect(JSON.stringify(all)).not.toContain("data:");
      });

      it("audits a lucide or emoji icon as written", async () => {
        const ctx = await createTestContext({ orgSlug: "audit-emoji-org" });
        await patchOrg(authHeaders(ctx), ctx.orgId, { icon: "emoji:🧠" });
        const rows = await db
          .select({ after: auditEvents.after })
          .from(auditEvents)
          .where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.updated")));
        expect(rows[0]!.after).toEqual({ icon: "emoji:🧠" });
      });

      it("serves no logo route any more", async () => {
        const ctx = await createTestContext({ orgSlug: "no-logo-route-org" });
        const owner = authHeaders(ctx);
        const get = await app.request(`/api/orgs/${ctx.orgId}/logo`, { headers: owner });
        expect(get.status).toBe(404);
        const put = await app.request(`/api/orgs/${ctx.orgId}/logo`, {
          method: "PUT",
          headers: { ...owner, "Content-Type": "image/webp" },
          body: new Uint8Array([1, 2, 3]),
        });
        expect(put.status).toBe(404);
      });
    });

    it("403s an admin — renaming the org is owner-only (org:update)", async () => {
      // The route reads `org:update` from the matrix now; before Phase 1 it
      // compared the role name. `admin` therefore must NOT hold `org:update`,
      // or the conversion would have widened who can re-slug the org.
      const ctx = await createTestContext({ orgSlug: "ownerorg" });
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { Cookie: admin.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Admin Rename" }),
      });
      expect(res.status).toBe(403);

      // Discriminating control: the same admin CAN write the settings, so the
      // 403 is about `org:update`, not about admins being locked out of the
      // org routes wholesale.
      const settings = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: admin.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ dashboard_sso_enabled: true }),
      });
      expect(settings.status).toBe(200);
    });

    it("200s the owner on the same request", async () => {
      const ctx = await createTestContext({ orgSlug: "ownerok" });
      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Owner Rename" }),
      });
      expect(res.status).toBe(200);
    });
  });

  describe("PATCH /api/orgs/:orgId/settings — api_version", () => {
    // `apiVersion` middleware is mounted on `*` and 400s on a pin it cannot
    // serve, so an unsupported value persisted here would lock the org out of
    // every authed route — including this one. The write path must make that
    // state unreachable.

    it("rejects a well-formed but unsupported api_version and leaves settings untouched", async () => {
      const ctx = await createTestContext();
      const before = await getOrgSettings(ctx.orgId);

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: "2020-01-01" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; param: string };
      expect(body.code).toBe("unsupported_api_version");
      expect(body.param).toBe("api_version");

      // The stored row, not just the response: a 400 that still wrote would
      // brick the org exactly the same way.
      expect(await getOrgSettings(ctx.orgId)).toEqual(before);
    });

    it("rejects a malformed api_version and leaves settings untouched", async () => {
      const ctx = await createTestContext();
      const before = await getOrgSettings(ctx.orgId);

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: "not-a-date" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; param: string };
      expect(body.code).toBe("unsupported_api_version");
      expect(body.param).toBe("api_version");

      expect(await getOrgSettings(ctx.orgId)).toEqual(before);
    });

    it("does not discard the other settings fields sent alongside a bad api_version", async () => {
      // The whole body is rejected — a partial write would leave the caller
      // guessing which half landed.
      const ctx = await createTestContext();

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: "2020-01-01", dashboard_sso_enabled: true }),
      });

      expect(res.status).toBe(400);
      const settings = await getOrgSettings(ctx.orgId);
      expect(settings.dashboard_sso_enabled).not.toBe(true);
    });

    it("accepts a supported api_version", async () => {
      const ctx = await createTestContext();

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: CURRENT_API_VERSION }),
      });

      expect(res.status).toBe(200);
      const settings = await getOrgSettings(ctx.orgId);
      expect(settings.api_version).toBe(CURRENT_API_VERSION);
    });

    it("audits the settings patch with camelCase keys, not the snake_case body (carve-out 4m)", async () => {
      const ctx = await createTestContext();

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          api_version: CURRENT_API_VERSION,
          dashboard_sso_enabled: true,
          restrict_package_copy: true,
          personal_space_role: { preset_role: "operator" },
        }),
      });
      expect(res.status).toBe(200);

      const [row] = await db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, "org.settings_updated")),
        );
      expect(row!.after).toEqual({
        apiVersion: CURRENT_API_VERSION,
        dashboardSsoEnabled: true,
        restrictPackageCopy: true,
        personalSpaceRole: { presetRole: "operator", customRoleId: null },
      });
    });

    it("leaves the org fully usable after a rejected write (self-brick regression)", async () => {
      // The test that actually pins the fix: before the write-path guard, the
      // rejected value above would have been persisted and every subsequent
      // request — including the PUT needed to undo it — would 400.
      const ctx = await createTestContext();

      // Pin the org first, so the middleware's org-pin branch is actually
      // exercised below rather than the no-pin fallback.
      const pin = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: CURRENT_API_VERSION }),
      });
      expect(pin.status).toBe(200);

      const bad = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: "2020-01-01" }),
      });
      expect(bad.status).toBe(400);

      // A plain read on an unrelated route still resolves a serveable version.
      const list = await app.request("/api/orgs", { headers: { Cookie: ctx.cookie } });
      expect(list.status).toBe(200);
      expect(list.headers.get("Appstrate-Version")).toBe(CURRENT_API_VERSION);

      // And the settings route itself is still reachable — the recovery path.
      const recover = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ dashboard_sso_enabled: true }),
      });
      expect(recover.status).toBe(200);
    });

    // What the write guard is actually FOR. The two auth methods do not fail
    // the same way once an unserveable pin is stored, and only one of them can
    // dig itself out. These plant the pin directly in the DB (the guard makes
    // it unreachable over HTTP) to reproduce the state a pre-guard write left
    // behind.
    describe("with an unserveable pin already stored", () => {
      async function pinDirectly(orgId: string, version: string) {
        await db
          .update(organizations)
          .set({ orgSettings: { api_version: version } })
          .where(eq(organizations.id, orgId));
      }

      it("session callers keep the recovery route: /api/orgs/ skips org context", async () => {
        const ctx = await createTestContext();
        await pinDirectly(ctx.orgId, "2020-01-01");

        // Org-scoped route: the pin branch runs, so this 400s.
        const runs = await app.request("/api/runs", {
          headers: {
            Cookie: ctx.cookie,
            "X-Org-Id": ctx.orgId,
            "X-Space-Id": ctx.defaultSpaceId,
          },
        });
        expect(runs.status).toBe(400);
        expect(((await runs.json()) as { code: string }).code).toBe("unsupported_api_version");

        // The settings route does NOT: `skipOrgContext()` returns true for
        // `/api/orgs/`, so `requireOrgContext` never runs, `c.get("orgId")` is
        // unset, and the middleware skips the pin branch entirely.
        const recover = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
          method: "PATCH",
          headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ api_version: CURRENT_API_VERSION }),
        });
        expect(recover.status).toBe(200);
        expect((await getOrgSettings(ctx.orgId)).api_version).toBe(CURRENT_API_VERSION);
      });

      it("API-key callers are locked out — including the recovery route", async () => {
        const ctx = await createTestContext();
        const key = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          name: "pin-lockout-key",
        });
        await pinDirectly(ctx.orgId, "2020-01-01");

        // `applyAuthPipeline` sets `orgId` inline from the key, before any
        // path-based skip — so the pin branch runs on EVERY route, this one
        // included. A headless operator has no self-serve remedy, which is
        // exactly why the write path must refuse to create this state.
        const recover = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${key.rawKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ api_version: CURRENT_API_VERSION }),
        });
        expect(recover.status).toBe(400);
        expect(((await recover.json()) as { code: string }).code).toBe("unsupported_api_version");
        // Still pinned — the write never landed.
        expect((await getOrgSettings(ctx.orgId)).api_version).toBe("2020-01-01");
      });
    });
  });

  describe("POST /api/orgs/:orgId/members", () => {
    it("creates an invitation even for an existing user (no silent direct-add)", async () => {
      const ctx = await createTestContext({ orgSlug: "memberorg" });
      const member = await createTestUser({ email: "member@test.com" });

      const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email: "member@test.com", role: "member" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      // Always a bare invitation — never a direct member add (the invitee
      // must accept first, so consent is explicit).
      expect(body.id).toBeTruthy();
      expect(body.token).toBeTruthy();
      expect(body.email).toBe("member@test.com");
      expect(body.role).toBe("member");
      expect(body).not.toHaveProperty("userId");

      // The invitation exists; no membership has been created yet.
      await assertDbHas(orgInvitations, eq(orgInvitations.email, "member@test.com"));
      await assertDbMissing(organizationMembers, eq(organizationMembers.userId, member.id));
    });

    it("creates invitation for non-existing user", async () => {
      const ctx = await createTestContext({ orgSlug: "memberorg" });
      const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email: "newuser@test.com", role: "admin" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      // Bare created invitation — same shape as the invitations list in
      // GET /api/orgs/:orgId (token included: endpoint is admin-gated)
      expect(body.id).toBeTruthy();
      expect(body.email).toBe("newuser@test.com");
      expect(body.role).toBe("admin");
      expect(body.token).toBeTruthy();
      expect(body.expiresAt).toBeTruthy();
      expect(body.createdAt).toBeTruthy();
      // No operation scraps
      expect(body).not.toHaveProperty("invited");
      expect(body).not.toHaveProperty("added");

      // Verify invitation in DB
      await assertDbHas(orgInvitations, eq(orgInvitations.email, "newuser@test.com"));
    });

    it("rejects invalid email", async () => {
      const ctx = await createTestContext({ orgSlug: "memberorg" });
      const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email: "not-an-email" }),
      });

      expect(res.status).toBe(400);
    });

    it("creates an invitation even when the email already belongs to a member", async () => {
      const ctx = await createTestContext({ orgSlug: "memberorg" });
      const member = await createTestUser({ email: "already@test.com" });
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email: "already@test.com" }),
      });

      // Re-inviting an existing member just creates a fresh pending invitation.
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.token).toBeTruthy();
    });
  });

  // Issue #657 — mutations return the bare full resource, not a stub.
  describe("PUT /api/orgs/:orgId/members/:userId", () => {
    it("lets an admin promote a member to admin", async () => {
      const ctx = await createTestContext({ orgSlug: "admin-role-org" });
      const admin = await createTestUser({ email: "admin-role@test.com" });
      const member = await createTestUser({ email: "member-role@test.com" });
      await addOrgMember(ctx.orgId, admin.id, "admin");
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "PUT",
        headers: { Cookie: admin.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { role: string };
      expect(body.role).toBe("admin");
    });

    it("does not let an admin change a peer admin's role", async () => {
      const ctx = await createTestContext({ orgSlug: "peer-admin-role-org" });
      const actor = await createTestUser({ email: "actor-admin@test.com" });
      const target = await createTestUser({ email: "target-admin@test.com" });
      await addOrgMember(ctx.orgId, actor.id, "admin");
      await addOrgMember(ctx.orgId, target.id, "admin");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${target.id}`, {
        method: "PUT",
        headers: { Cookie: actor.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      });

      expect(res.status).toBe(403);

      const detailRes = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });
      const detail = (await detailRes.json()) as { members: { userId: string; role: string }[] };
      expect(detail.members.find((member) => member.userId === target.id)?.role).toBe("admin");
    });

    it("returns the bare member DTO (same shape as the members list)", async () => {
      const ctx = await createTestContext({ orgSlug: "roleorg" });
      const member = await createTestUser({ email: "promote@test.com" });
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "PUT",
        headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ role: "admin" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      // Bare member DTO — same shape as the members list in GET /api/orgs/:orgId
      expect(body.userId).toBe(member.id);
      expect(body.role).toBe("admin");
      expect(body.email).toBe("promote@test.com");
      expect(body.joinedAt).toBeTruthy();
      expect(Object.keys(body).sort()).toEqual([
        "displayName",
        "email",
        "joinedAt",
        "personal_space_default_role",
        "personal_space_role",
        "role",
        "spaces",
        "userId",
      ]);
      expect(body.personal_space_role).toBeNull();

      // Persisted
      await assertDbHas(
        organizationMembers,
        and(eq(organizationMembers.userId, member.id), eq(organizationMembers.role, "admin"))!,
      );
    });
  });

  describe("PATCH /api/orgs/:orgId/invitations/:invitationId", () => {
    it("lets an admin change a pending invitation's role", async () => {
      const ctx = await createTestContext({ orgSlug: "admin-invitation-role-org" });
      const admin = await createTestUser({ email: "invitation-admin@test.com" });
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const invitation = await createInvitation({
        email: "admin-invitee@test.com",
        orgId: ctx.orgId,
        role: "member",
        invitedBy: ctx.user.id,
        spaceAssignments: [],
      });

      const res = await app.request(`/api/orgs/${ctx.orgId}/invitations/${invitation.id}`, {
        method: "PATCH",
        headers: { Cookie: admin.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { role: string };
      expect(body.role).toBe("admin");
    });

    it("returns the bare invitation DTO (same shape as the invitations list)", async () => {
      const ctx = await createTestContext({ orgSlug: "invorg" });
      const invitation = await createInvitation({
        email: "invitee@test.com",
        orgId: ctx.orgId,
        role: "member",
        invitedBy: ctx.user.id,
        spaceAssignments: [],
      });

      const res = await app.request(`/api/orgs/${ctx.orgId}/invitations/${invitation.id}`, {
        method: "PATCH",
        headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ role: "admin" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      // Bare invitation DTO — same shape as the invitations list in
      // GET /api/orgs/:orgId (token kept in the full invitation DTO)
      expect(body.id).toBe(invitation.id);
      expect(body.role).toBe("admin");
      expect(body.email).toBe("invitee@test.com");
      expect(body.token).toBe(invitation.token);
      expect(Object.keys(body).sort()).toEqual([
        "createdAt",
        "email",
        "expiresAt",
        "id",
        "role",
        "space_assignments",
        "status",
        "token",
      ]);
      expect(body.status).toBe("pending");

      // Persisted
      await assertDbHas(
        orgInvitations,
        and(eq(orgInvitations.id, invitation.id), eq(orgInvitations.role, "admin"))!,
      );
    });
  });

  describe("DELETE /api/orgs/:orgId/members/:userId", () => {
    it("lets an admin remove a regular member", async () => {
      const ctx = await createTestContext({ orgSlug: "admin-remove-member-org" });
      const admin = await createTestUser({ email: "remove-member-admin@test.com" });
      const member = await createTestUser({ email: "remove-member@test.com" });
      await addOrgMember(ctx.orgId, admin.id, "admin");
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "DELETE",
        headers: { Cookie: admin.cookie },
      });

      expect(res.status).toBe(204);
    });

    it("does not let an admin remove a peer admin", async () => {
      const ctx = await createTestContext({ orgSlug: "remove-peer-admin-org" });
      const actor = await createTestUser({ email: "remove-actor@test.com" });
      const target = await createTestUser({ email: "remove-target@test.com" });
      await addOrgMember(ctx.orgId, actor.id, "admin");
      await addOrgMember(ctx.orgId, target.id, "admin");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${target.id}`, {
        method: "DELETE",
        headers: { Cookie: actor.cookie },
      });

      expect(res.status).toBe(403);

      const detailRes = await app.request(`/api/orgs/${ctx.orgId}`, {
        headers: { Cookie: ctx.cookie },
      });
      const detail = (await detailRes.json()) as { members: { userId: string }[] };
      expect(detail.members.some((member) => member.userId === target.id)).toBe(true);
    });

    it("removes the member and returns 204 with an empty body", async () => {
      const ctx = await createTestContext({ orgSlug: "delmemorg" });
      const member = await createTestUser({ email: "leaver@test.com" });
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });

      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");

      const rows = await db
        .select()
        .from(organizationMembers)
        .where(
          and(eq(organizationMembers.userId, member.id), eq(organizationMembers.orgId, ctx.orgId)),
        );
      expect(rows).toHaveLength(0);
    });

    it("drops the leaver's connection-request rows and the requests left with no recipient", async () => {
      const ctx = await createTestContext({ orgSlug: "delreqorg" });
      const leaver = await createTestUser({ email: "req-leaver@test.com" });
      const other = await createTestUser({ email: "req-other@test.com" });
      await addOrgMember(ctx.orgId, leaver.id, "member");
      await addOrgMember(ctx.orgId, other.id, "member");
      const pkg = await seedPackage({
        orgId: ctx.orgId,
        id: `@${ctx.org.slug}/gmail`,
        type: "integration",
        source: "local",
      });
      const [set] = await db
        .insert(integrationScopeSets)
        .values({
          orgId: ctx.orgId,
          packageId: pkg.id,
          authKey: "google",
          name: "Écriture",
          scopes: ["write"],
        })
        .returning({ id: integrationScopeSets.id });
      const insertRequest = async (recipients: string[]) => {
        const [row] = await db
          .insert(connectionRequests)
          .values({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            packageId: pkg.id,
            authKey: "google",
            scopeSetId: set!.id,
          })
          .returning({ id: connectionRequests.id });
        await db
          .insert(connectionRequestRecipients)
          .values(recipients.map((userId) => ({ requestId: row!.id, userId })));
        return row!.id;
      };
      await insertRequest([leaver.id]);
      const shared = await insertRequest([leaver.id, other.id]);

      // The same user is a recipient in a second organization: nothing there is touched.
      const elsewhere = await createTestContext({ orgSlug: "delreqorg2" });
      await addOrgMember(elsewhere.orgId, leaver.id, "member");
      const elsewherePkg = await seedPackage({
        orgId: elsewhere.orgId,
        id: `@${elsewhere.org.slug}/gmail`,
        type: "integration",
        source: "local",
      });
      const [elsewhereSet] = await db
        .insert(integrationScopeSets)
        .values({
          orgId: elsewhere.orgId,
          packageId: elsewherePkg.id,
          authKey: "google",
          name: "Écriture",
          scopes: ["write"],
        })
        .returning({ id: integrationScopeSets.id });
      const [elsewhereRequest] = await db
        .insert(connectionRequests)
        .values({
          orgId: elsewhere.orgId,
          spaceId: elsewhere.defaultSpaceId,
          packageId: elsewherePkg.id,
          authKey: "google",
          scopeSetId: elsewhereSet!.id,
        })
        .returning({ id: connectionRequests.id });
      await db
        .insert(connectionRequestRecipients)
        .values({ requestId: elsewhereRequest!.id, userId: leaver.id });

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${leaver.id}`, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });
      expect(res.status).toBe(204);

      expect((await db.select().from(connectionRequests)).map((r) => r.id).sort()).toEqual(
        [shared, elsewhereRequest!.id].sort(),
      );
      expect(
        (await db.select().from(connectionRequestRecipients))
          .map((r) => [r.requestId, r.userId])
          .sort(),
      ).toEqual(
        [
          [shared, other.id],
          [elsewhereRequest!.id, leaver.id],
        ].sort(),
      );
    });
  });

  describe("GET /api/orgs/:orgId/members/:userId/departure-impact", () => {
    const preview = (cookie: string, orgId: string, userId: string) =>
      app.request(`/api/orgs/${orgId}/members/${userId}/departure-impact`, {
        headers: { Cookie: cookie },
      });

    it("lists the member's team-space schedules for an owner, writing nothing", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-owner-org" });
      const member = await createTestUser({ name: "Leaving Member" });
      await addOrgMember(ctx.orgId, member.id, "member");
      const pkg = await seedPackage({ orgId: ctx.orgId, id: `@${ctx.org.slug}/impact-agent` });
      const schedule = await seedSchedule({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: member.id,
        name: "Nightly",
        enabled: true,
      });

      const res = await preview(ctx.cookie, ctx.orgId, member.id);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        object: "list",
        hasMore: false,
        data: [
          {
            id: schedule.id,
            name: "Nightly",
            space: { id: ctx.defaultSpaceId, name: "Default" },
            packageId: pkg.id,
            actor: { type: "user", id: member.id, name: "Leaving Member" },
            cause: "actor_left_org",
            lost_integrations: [],
          },
        ],
      });
      const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(row!.enabled).toBe(true);
    });

    it("refuses a plain member", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-member-org" });
      const actor = await createTestUser();
      const target = await createTestUser();
      await addOrgMember(ctx.orgId, actor.id, "member");
      await addOrgMember(ctx.orgId, target.id, "member");

      const res = await preview(actor.cookie, ctx.orgId, target.id);

      expect(res.status).toBe(403);
    });

    it("refuses an admin previewing an owner, as the removal would", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-admin-org" });
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");

      const res = await preview(admin.cookie, ctx.orgId, ctx.user.id);

      expect(res.status).toBe(403);
    });

    it("lets an owner on a session preview a co-owner", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-coowner-org" });
      const coOwner = await createTestUser();
      await addOrgMember(ctx.orgId, coOwner.id, "owner");

      const res = await preview(ctx.cookie, ctx.orgId, coOwner.id);

      expect(res.status).toBe(200);
    });

    it("answers an empty list for a member with nothing to stop", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-empty-org" });
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await preview(ctx.cookie, ctx.orgId, member.id);

      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: unknown[] }).data).toEqual([]);
    });

    it("shows a credential confined to spaces only the items of the spaces it may name", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-confined-org" });
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");
      const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const pkg = await seedPackage({ orgId: ctx.orgId, id: `@${ctx.org.slug}/impact-agent` });
      const inDefault = await seedSchedule({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: member.id,
        enabled: true,
      });
      const inOther = await seedSchedule({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: other.id,
        userId: member.id,
        enabled: true,
      });
      const idsSeenBy = async (headers: Record<string, string>) => {
        const res = await app.request(
          `/api/orgs/${ctx.orgId}/members/${member.id}/departure-impact`,
          { headers },
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: { id: string }[] }).data.map((item) => item.id);
      };

      expect((await idsSeenBy({ Cookie: ctx.cookie })).sort()).toEqual(
        [inDefault.id, inOther.id].sort(),
      );
      const confined = loopbackHeaders(ctx, ctx.orgId, {
        orgRole: "owner",
        permissions: [...orgPermissions("owner")],
        spaceIds: [ctx.defaultSpaceId],
      });
      expect(await idsSeenBy(confined)).toEqual([inDefault.id]);
    });

    it("answers 404 for a user who is not a member", async () => {
      const ctx = await createTestContext({ orgSlug: "impact-unknown-org" });
      const stranger = await createTestUser();

      const res = await preview(ctx.cookie, ctx.orgId, stranger.id);

      expect(res.status).toBe(404);
    });
  });

  // Several owners, one invariant: an org always keeps at least one. Only an
  // owner touches an owner; an admin's reach is unchanged.
  describe("owner management", () => {
    const changeRole = (cookie: string, orgId: string, userId: string, role: string) =>
      app.request(`/api/orgs/${orgId}/members/${userId}`, {
        method: "PUT",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
    const remove = (cookie: string, orgId: string, userId: string) =>
      app.request(`/api/orgs/${orgId}/members/${userId}`, {
        method: "DELETE",
        headers: { Cookie: cookie },
      });
    const roleOf = async (orgId: string, userId: string) =>
      (
        await db
          .select({ role: organizationMembers.role })
          .from(organizationMembers)
          .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)))
      )[0]?.role;

    it("lets an owner promote a member to owner", async () => {
      const ctx = await createTestContext();
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");

      const res = await changeRole(ctx.cookie, ctx.orgId, member.id, "owner");
      expect(res.status, await res.clone().text()).toBe(200);
      expect(((await res.json()) as { role: string }).role).toBe("owner");
      expect(await roleOf(ctx.orgId, member.id)).toBe("owner");
    });

    it("refuses an admin promoting anyone to owner", async () => {
      const ctx = await createTestContext();
      const admin = await createTestUser();
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      await addOrgMember(ctx.orgId, member.id, "member");

      await expectProblem(await changeRole(admin.cookie, ctx.orgId, member.id, "owner"), 403);
      expect(await roleOf(ctx.orgId, member.id)).toBe("member");
    });

    it("lets an owner demote and remove a co-owner", async () => {
      const ctx = await createTestContext();
      const coOwner = await createTestUser();
      await addOrgMember(ctx.orgId, coOwner.id, "owner");

      expect((await changeRole(ctx.cookie, ctx.orgId, coOwner.id, "admin")).status).toBe(200);
      expect(await roleOf(ctx.orgId, coOwner.id)).toBe("admin");

      await changeRole(ctx.cookie, ctx.orgId, coOwner.id, "owner");
      expect((await remove(ctx.cookie, ctx.orgId, coOwner.id)).status).toBe(204);
      expect(await roleOf(ctx.orgId, coOwner.id)).toBeUndefined();
    });

    it("refuses an admin demoting or removing an owner", async () => {
      const ctx = await createTestContext();
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");

      await expectProblem(await changeRole(admin.cookie, ctx.orgId, ctx.user.id, "member"), 403);
      await expectProblem(await remove(admin.cookie, ctx.orgId, ctx.user.id), 403);
      expect(await roleOf(ctx.orgId, ctx.user.id)).toBe("owner");
    });

    it("still refuses an invitation granting owner (400)", async () => {
      const ctx = await createTestContext();
      const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
        method: "POST",
        headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email: "would-be-owner@test.com", role: "owner" }),
      });
      await expectProblem(res, 400);
      await assertDbMissing(orgInvitations, eq(orgInvitations.email, "would-be-owner@test.com"));
    });

    it("revokes the removed member's API keys and records them on the audit", async () => {
      const ctx = await createTestContext();
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: member.id,
        scopes: ["agents:read"],
      });

      expect((await remove(ctx.cookie, ctx.orgId, member.id)).status).toBe(204);

      const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
      expect(row!.revokedAt).not.toBeNull();
      const [event] = await db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.action, "org.member_removed"), eq(auditEvents.resourceId, member.id)),
        );
      expect((event!.after as { revokedApiKeyIds: string[] }).revokedApiKeyIds).toEqual([key.id]);
    });
  });

  describe("POST /api/orgs/:orgId/leave", () => {
    const leave = (orgId: string, headers: Record<string, string>) =>
      app.request(`/api/orgs/${orgId}/leave`, { method: "POST", headers });
    const isMember = async (orgId: string, userId: string) =>
      (
        await db
          .select()
          .from(organizationMembers)
          .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)))
      ).length === 1;
    /** A member through the real door — membership row AND personal space. */
    const joined = async (orgId: string, role: "admin" | "member" | "guest" | "owner") => {
      const user = await createTestUser();
      await db.transaction((tx) => provisionMember(tx, orgId, user.id, role));
      return user;
    };

    for (const role of ["member", "admin", "guest"] as const) {
      it(`lets a ${role} leave, after which the org is out of their reach`, async () => {
        const ctx = await createTestContext();
        const leaver = await joined(ctx.orgId, role);

        const res = await leave(ctx.orgId, { Cookie: leaver.cookie });
        expect(res.status, await res.clone().text()).toBe(204);
        expect(await res.text()).toBe("");
        expect(await isMember(ctx.orgId, leaver.id)).toBe(false);

        const listed = await app.request("/api/orgs", { headers: { Cookie: leaver.cookie } });
        const ids = ((await listed.json()) as { data: { id: string }[] }).data.map((o) => o.id);
        expect(ids).not.toContain(ctx.orgId);
        expect(
          (await app.request(`/api/orgs/${ctx.orgId}`, { headers: { Cookie: leaver.cookie } }))
            .status,
        ).toBe(403);
        expect(
          (
            await app.request("/api/spaces", {
              headers: { Cookie: leaver.cookie, "X-Org-Id": ctx.orgId },
            })
          ).status,
        ).toBe(403);
      });
    }

    it("refuses the last owner (409 last_owner) and keeps them", async () => {
      const ctx = await createTestContext();
      await joined(ctx.orgId, "admin");

      await expectProblem(await leave(ctx.orgId, { Cookie: ctx.cookie }), 409, {
        code: "last_owner",
      });
      expect(await isMember(ctx.orgId, ctx.user.id)).toBe(true);
    });

    it("lets an owner leave once another member is promoted to owner", async () => {
      const ctx = await createTestContext();
      const successor = await joined(ctx.orgId, "member");
      const promoted = await app.request(`/api/orgs/${ctx.orgId}/members/${successor.id}`, {
        method: "PUT",
        headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "owner" }),
      });
      expect(promoted.status).toBe(200);

      expect((await leave(ctx.orgId, { Cookie: ctx.cookie })).status).toBe(204);
      expect(await isMember(ctx.orgId, ctx.user.id)).toBe(false);
      // The successor is now the last owner, and the invariant holds for them too.
      await expectProblem(await leave(ctx.orgId, { Cookie: successor.cookie }), 409, {
        code: "last_owner",
      });
    });

    it("refuses a non-member (403)", async () => {
      const ctx = await createTestContext();
      const outsider = await createTestUser();
      await expectProblem(await leave(ctx.orgId, { Cookie: outsider.cookie }), 403);
    });

    it("refuses an API key, even its creator's own (403), and the membership survives", async () => {
      const ctx = await createTestContext();
      const member = await joined(ctx.orgId, "member");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: member.id,
        scopes: ["agents:read"],
      });

      await expectProblem(await leave(ctx.orgId, { Authorization: `Bearer ${key.rawKey}` }), 403);
      expect(await isMember(ctx.orgId, member.id)).toBe(true);
    });

    it("judges a leave under a role preview on the real membership", async () => {
      const ctx = await createTestContext();
      await joined(ctx.orgId, "member");

      // Previewed as `member` the sole owner would look free to go; the real
      // row says otherwise.
      await expectProblem(
        await leave(ctx.orgId, { Cookie: ctx.cookie, "X-View-As": "org_role=member" }),
        409,
        { code: "last_owner" },
      );
      expect(await isMember(ctx.orgId, ctx.user.id)).toBe(true);
    });

    it("offboards like a removal, and a re-invite gives back the space but not the key", async () => {
      const ctx = await createTestContext();
      const leaver = await joined(ctx.orgId, "member");
      const [personal] = await db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, ctx.orgId), eq(spaces.ownerUserId, leaver.id)));
      await seedSpaceMember({
        spaceId: ctx.defaultSpaceId,
        userId: leaver.id,
        presetRole: "builder",
      });
      const pkg = await seedPackage({ orgId: ctx.orgId, id: `@${ctx.org.slug}/leaver-agent` });
      const schedule = await seedSchedule({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: leaver.id,
        enabled: true,
        nextRunAt: new Date(Date.now() + 3600_000),
      });
      await db.insert(notifications).values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: leaver.id,
        type: "run_failed",
        payload: { packageId: pkg.id, agent_name: null, status: "failed" },
      });
      const leaverRun = await seedRun({
        packageId: pkg.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: leaver.id,
        status: "success",
      });
      await db.insert(runReads).values({
        runId: leaverRun.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: leaver.id,
      });
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: leaver.id,
        scopes: ["agents:read"],
      });
      const bearer = { Authorization: `Bearer ${key.rawKey}` };
      // Control: the key authenticates before the departure.
      expect((await app.request("/api/orgs", { headers: bearer })).status).toBe(200);

      expect((await leave(ctx.orgId, { Cookie: leaver.cookie })).status).toBe(204);

      const [orphaned] = await db.select().from(spaces).where(eq(spaces.id, personal!.id));
      expect(orphaned!.orphanedAt).not.toBeNull();
      expect(
        await db.select().from(spaceMembers).where(eq(spaceMembers.userId, leaver.id)),
      ).toEqual([]);
      const [disabled] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(disabled!.enabled).toBe(false);
      expect(
        await db.select().from(notifications).where(eq(notifications.recipientId, leaver.id)),
      ).toEqual([]);
      expect(await db.select().from(runReads).where(eq(runReads.recipientId, leaver.id))).toEqual(
        [],
      );
      const [revoked] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
      expect(revoked!.revokedAt).not.toBeNull();
      expect((await app.request("/api/orgs", { headers: bearer })).status).toBe(401);

      const [event] = await db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.action, "org.member_left"), eq(auditEvents.resourceId, leaver.id)),
        );
      expect(event).toBeDefined();
      expect(event!.orgId).toBe(ctx.orgId);
      expect(event!.after).toMatchObject({
        orphanedSpaceIds: [personal!.id],
        revokedApiKeyIds: [key.id],
      });

      // Re-invite inside the window: the personal space comes back…
      const inv = await seedInvitation({
        orgId: ctx.orgId,
        email: leaver.email,
        invitedBy: ctx.user.id,
        role: "member",
      });
      const accepted = await app.request(`/invite/${inv.token}/accept`, {
        method: "POST",
        headers: { Cookie: leaver.cookie },
      });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      const [returned] = await db.select().from(spaces).where(eq(spaces.id, personal!.id));
      expect(returned!.orphanedAt).toBeNull();
      // …but the key stays dead: membership alone would have revived it.
      expect((await app.request("/api/orgs", { headers: bearer })).status).toBe(401);
    });
  });

  describe("DELETE /api/orgs/:orgId/invitations/:invitationId", () => {
    it("revokes the invitation and returns 204 with an empty body", async () => {
      const ctx = await createTestContext({ orgSlug: "delinvorg" });
      const invitation = await createInvitation({
        email: "revoked@test.com",
        orgId: ctx.orgId,
        role: "member",
        invitedBy: ctx.user.id,
        spaceAssignments: [],
      });

      const res = await app.request(`/api/orgs/${ctx.orgId}/invitations/${invitation.id}`, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });

      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");

      // Soft-cancel: the row is kept with status flipped to "cancelled".
      const [row] = await db
        .select()
        .from(orgInvitations)
        .where(eq(orgInvitations.id, invitation.id));
      expect(row!.status).toBe("cancelled");
    });

    it.each(["accepted", "declined", "cancelled", "expired"] as const)(
      "answers 404 for an invitation already %s, which keeps its status and is not audited",
      async (status) => {
        const ctx = await createTestContext({ orgSlug: "settledinvorg" });
        const invitation = await createInvitation({
          email: "settled@test.com",
          orgId: ctx.orgId,
          role: "member",
          invitedBy: ctx.user.id,
          spaceAssignments: [],
        });
        await db.update(orgInvitations).set({ status }).where(eq(orgInvitations.id, invitation.id));

        const res = await app.request(`/api/orgs/${ctx.orgId}/invitations/${invitation.id}`, {
          method: "DELETE",
          headers: orgOnlyHeaders(ctx),
        });

        expect(res.status).toBe(404);
        const [row] = await db
          .select()
          .from(orgInvitations)
          .where(eq(orgInvitations.id, invitation.id));
        expect(row!.status).toBe(status);
        expect(
          await db
            .select()
            .from(auditEvents)
            .where(eq(auditEvents.action, "org.invitation_cancelled")),
        ).toHaveLength(0);
      },
    );

    it.each([crypto.randomUUID(), "not-an-invitation-id"])(
      "answers 404 for the unknown invitation %s",
      async (invitationId) => {
        const ctx = await createTestContext({ orgSlug: "unknowninvorg" });
        const res = await app.request(`/api/orgs/${ctx.orgId}/invitations/${invitationId}`, {
          method: "DELETE",
          headers: orgOnlyHeaders(ctx),
        });
        expect(res.status).toBe(404);
      },
    );
  });

  it("treats a pending invitation past its expiry as gone: not listed, edited or cancelled", async () => {
    const ctx = await createTestContext({ orgSlug: "expiredinvorg" });
    const seed = (email: string, expiresAt: Date) =>
      seedInvitation({ orgId: ctx.orgId, email, invitedBy: ctx.user.id, expiresAt });
    const expired = await seed("late@test.com", new Date(Date.now() - 1000));
    const open = await seed("open@test.com", new Date(Date.now() + 60_000));

    const detail = await app.request(`/api/orgs/${ctx.orgId}`, { headers: orgOnlyHeaders(ctx) });
    const { invitations } = (await detail.json()) as { invitations: { id: string }[] };
    expect(invitations.map((invitation) => invitation.id)).toEqual([open.id]);

    const path = `/api/orgs/${ctx.orgId}/invitations/${expired.id}`;
    const edited = await app.request(path, {
      method: "PATCH",
      headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ role: "admin" }),
    });
    expect(edited.status).toBe(404);
    const cancelled = await app.request(path, { method: "DELETE", headers: orgOnlyHeaders(ctx) });
    expect(cancelled.status).toBe(404);
  });

  // Issue #172 — API keys must stay confined to their bound organization.
  // Setup: a user belongs to two orgs (A + B); a key issued in A must
  // never be able to read, enumerate, or mutate B.
  describe("API key org scope (issue #172)", () => {
    async function setupTwoOrgKey() {
      const ctxA = await createTestContext({ orgSlug: "org-a-172" });
      const orgB = await createTestOrg(ctxA.user.id, { slug: "org-b-172" });
      const apiKey = await seedApiKey({
        orgId: ctxA.orgId,
        spaceId: ctxA.defaultSpaceId,
        createdBy: ctxA.user.id,
        scopes: ["agents:read", "spaces:read", "spaces:write", "spaces:delete"],
      });
      return {
        ctxA,
        orgB: orgB.org,
        bearer: { Authorization: `Bearer ${apiKey.rawKey}` },
      };
    }

    it("GET /api/orgs returns only the key's org", async () => {
      const { ctxA, orgB, bearer } = await setupTwoOrgKey();

      const res = await app.request("/api/orgs", { headers: bearer });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      const ids = body.data.map((o) => o.id);
      expect(ids).toContain(ctxA.orgId);
      expect(ids).not.toContain(orgB.id);
      expect(body.data).toHaveLength(1);
    });

    it("GET /api/orgs/:keyOrgId still works", async () => {
      const { ctxA, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${ctxA.orgId}`, { headers: bearer });
      expect(res.status).toBe(200);
    });

    it("GET /api/orgs/:otherOrgId returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}`, { headers: bearer });
      expect(res.status).toBe(403);
    });

    it("PUT /api/orgs/:otherOrgId returns 403 and does not mutate", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}`, {
        method: "PATCH",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "PWNED" }),
      });
      expect(res.status).toBe(403);
      const [row] = await db
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, orgB.id));
      expect(row?.name).not.toBe("PWNED");
    });

    it("DELETE /api/orgs/:otherOrgId returns 403 and org B still exists", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}`, {
        method: "DELETE",
        headers: bearer,
      });
      expect(res.status).toBe(403);
      await assertDbHas(organizations, eq(organizations.id, orgB.id));
    });

    it("POST /api/orgs returns 403 — API keys cannot create orgs", async () => {
      const { bearer } = await setupTwoOrgKey();
      const res = await app.request("/api/orgs", {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Pwn Org", slug: "pwn-org" }),
      });
      expect(res.status).toBe(403);
    });

    it("POST /api/orgs/:otherOrgId/members returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/members`, {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "attacker@test.com", role: "admin" }),
      });
      expect(res.status).toBe(403);
    });

    it("PUT /api/orgs/:otherOrgId/members/:userId returns 403", async () => {
      const { orgB, bearer, ctxA } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/members/${ctxA.user.id}`, {
        method: "PUT",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      });
      expect(res.status).toBe(403);
    });

    it("DELETE /api/orgs/:otherOrgId/members/:userId returns 403", async () => {
      const { orgB, bearer, ctxA } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/members/${ctxA.user.id}`, {
        method: "DELETE",
        headers: bearer,
      });
      expect(res.status).toBe(403);
    });

    it("PATCH /api/orgs/:otherOrgId/invitations/:invId returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/invitations/inv_x`, {
        method: "PATCH",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "owner" }),
      });
      expect(res.status).toBe(403);
    });

    it("DELETE /api/orgs/:otherOrgId/invitations/:invId returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/invitations/inv_x`, {
        method: "DELETE",
        headers: bearer,
      });
      expect(res.status).toBe(403);
    });

    it("GET /api/orgs/:otherOrgId/settings returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/settings`, { headers: bearer });
      expect(res.status).toBe(403);
    });

    it("PATCH /api/orgs/:otherOrgId/settings returns 403", async () => {
      const { orgB, bearer } = await setupTwoOrgKey();
      const res = await app.request(`/api/orgs/${orgB.id}/settings`, {
        method: "PATCH",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ api_version: "2026-03-21" }),
      });
      expect(res.status).toBe(403);
    });

    it("session cookie still sees both orgs (regression guard)", async () => {
      const { ctxA, orgB } = await setupTwoOrgKey();
      const res = await app.request("/api/orgs", {
        headers: { Cookie: ctxA.cookie },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      const ids = body.data.map((o) => o.id);
      expect(ids).toContain(ctxA.orgId);
      expect(ids).toContain(orgB.id);
    });
  });

  // ── CRIT-02 — API keys must not reach org administration ─────────────────
  //
  // Org administration is org-level and session-only: `org:*` and `members:*`
  // are absent from the API-key scope allowlist, so a key never holds them —
  // whatever its creator's role, and whatever scopes it carries (`runs:read`
  // here).
  //
  // Unlike the issue-#172 suite above (foreign org → apiKeyOrgScopeGuard),
  // these requests target the key's OWN org: drop the session-only rule and
  // the creator's owner standing flows straight into the key, so every gated
  // request below succeeds — each 403 assertion here fails.
  describe("API keys cannot administer their OWN org (CRIT-02)", () => {
    async function setupOwnerKeyInOwnOrg() {
      const ctx = await createTestContext({ orgSlug: "crit02-org" });
      // A second, removable member — the target of remove/change-role.
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");
      const apiKey = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id, // creator is the org OWNER
        scopes: ["runs:read"], // narrow scope — must NOT inherit owner rights
      });
      return {
        ctx,
        member,
        bearer: { Authorization: `Bearer ${apiKey.rawKey}` },
      };
    }

    it("PUT /api/orgs/:keyOrgId with an owner-created API key → 403, org not renamed", async () => {
      const { ctx, bearer } = await setupOwnerKeyInOwnOrg();

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "PWNED-BY-KEY" }),
      });

      expect(res.status).toBe(403);
      const [row] = await db
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, ctx.orgId));
      expect(row?.name).not.toBe("PWNED-BY-KEY");
    });

    it("DELETE /api/orgs/:keyOrgId with an owner-created API key → 403, org survives", async () => {
      const { ctx, bearer } = await setupOwnerKeyInOwnOrg();

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "DELETE",
        headers: bearer,
      });

      expect(res.status).toBe(403);
      await assertDbHas(organizations, eq(organizations.id, ctx.orgId));
    });

    it("DELETE /api/orgs/:keyOrgId/members/:userId → 403, membership survives", async () => {
      const { ctx, member, bearer } = await setupOwnerKeyInOwnOrg();

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "DELETE",
        headers: bearer,
      });

      expect(res.status).toBe(403);
      await assertDbHas(
        organizationMembers,
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, member.id))!,
      );
    });

    it("PUT /api/orgs/:keyOrgId/members/:userId → 403, role unchanged", async () => {
      const { ctx, member, bearer } = await setupOwnerKeyInOwnOrg();

      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "PUT",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      });

      expect(res.status).toBe(403);
      const [row] = await db
        .select({ role: organizationMembers.role })
        .from(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, member.id)),
        );
      expect(row?.role).toBe("member");
    });

    it("PUT /api/orgs/:keyOrgId/settings → 403, settings unchanged", async () => {
      const { ctx, bearer } = await setupOwnerKeyInOwnOrg();

      const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ dashboard_sso_enabled: true }),
      });

      expect(res.status).toBe(403);
      const settings = await getOrgSettings(ctx.orgId);
      expect(settings.dashboard_sso_enabled).not.toBe(true);
    });

    it("the owner's COOKIE SESSION still performs every gated operation (feature intact)", async () => {
      // The regression that proves the fix rejects the auth METHOD, not the
      // operations themselves: the same human owner over a cookie session
      // must keep full org administration.
      const { ctx, member } = await setupOwnerKeyInOwnOrg();
      const cookieHeaders = { Cookie: ctx.cookie, "Content-Type": "application/json" };

      const rename = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "PATCH",
        headers: cookieHeaders,
        body: JSON.stringify({ name: "Renamed By Owner" }),
      });
      expect(rename.status).toBe(200);

      const settings = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
        method: "PATCH",
        headers: cookieHeaders,
        body: JSON.stringify({ dashboard_sso_enabled: true }),
      });
      expect(settings.status).toBe(200);

      const roleChange = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "PUT",
        headers: cookieHeaders,
        body: JSON.stringify({ role: "admin" }),
      });
      expect(roleChange.status).toBe(200);

      const removal = await app.request(`/api/orgs/${ctx.orgId}/members/${member.id}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(removal.status).toBe(204);
      await assertDbMissing(
        organizationMembers,
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, member.id))!,
      );

      const deletion = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(deletion.status).toBe(204);
      await assertDbMissing(organizations, eq(organizations.id, ctx.orgId));
    });
  });

  describe("DELETE /api/orgs/:orgId", () => {
    it("deletes the org and persists an org.deleted audit event (issue #546)", async () => {
      const ctx = await createTestContext({ orgName: "Doomed Org", orgSlug: "doomed-org" });

      const res = await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(204);

      // Org row is gone.
      const orgRows = await db.select().from(organizations).where(eq(organizations.id, ctx.orgId));
      expect(orgRows).toHaveLength(0);

      // The audit event survives the deletion: org_id is denormalized (no FK),
      // so it keeps the deleted org's id.
      const events = await db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.action, "org.deleted"), eq(auditEvents.resourceId, ctx.orgId)));
      expect(events).toHaveLength(1);
      const row = events[0]!;
      expect(row.orgId).toBe(ctx.orgId);
      expect(row.resourceType).toBe("org");
    });

    it("retains the org's existing audit trail after deletion (no FK cascade)", async () => {
      const ctx = await createTestContext({ orgSlug: "doomed-org-2" });

      // A pre-existing audit row for the org.
      await recordAudit({
        orgId: ctx.orgId,
        actorType: "user",
        actorId: ctx.user.id,
        action: "connection.created",
        resourceType: "connection",
        resourceId: "conn_keepme",
      });

      await app.request(`/api/orgs/${ctx.orgId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });

      // The historical row outlives its org instead of being cascade-wiped.
      const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
      const actions = rows.map((r) => r.action);
      expect(actions).toContain("connection.created");
      expect(actions).toContain("org.deleted");
    });
  });
});
