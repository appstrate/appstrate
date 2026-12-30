// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `/api/me/*` — user-scoped identity routes.
 *
 * Covers the auth-method matrix (`cookie session`, API key) for both routes
 * plus the chicken-and-egg invariant: `/api/me/orgs` must succeed WITHOUT
 * `X-Org-Id`. End-user (OIDC) coverage lives in the OIDC module's own
 * integration suite — keeping the OIDC plugin out of this core file
 * preserves the zero-footprint test invariant.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestUser,
  createTestContext,
  createTestOrg,
  memberContext,
  authHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedInvitation,
  seedPackage,
  seedPublishedVersion,
  seedSpacePackage,
  seedSpace,
  seedSpaceMember,
} from "../../helpers/seed.ts";
import { db } from "../../helpers/db.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import {
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import {
  __resetSystemIntegrationsForTest,
  initSystemIntegrations,
} from "../../../src/services/integration-client-registry.ts";
import { assertDbHas, assertDbMissing } from "../../helpers/assertions.ts";
import {
  auditEvents,
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClients,
  integrationPins,
  organizations,
  profiles,
  user,
} from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { encryptCredentials } from "@appstrate/connect";

import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { recordToolSnapshot } from "../../../src/services/integration-tool-snapshots.ts";
import { readToolSnapshots } from "../../../src/services/integration-tool-snapshot-reads.ts";
import { integrationToolApprovals, integrationToolBlocks } from "@appstrate/db/schema";

const app = getTestApp();

/**
 * Space-scoped in `spaceId`, or org-scoped (connected from `originSpaceId`) when `spaceId` is
 * null. `sharedWithSpace` shares it into `spaceId` (or its origin).
 */
// Each seeded connection is a second older than the next: "oldest first" never ties.
let seededConnections = 0;

async function seedConnectionFor(opts: {
  orgId: string;
  spaceId: string | null;
  originSpaceId?: string;
  integrationId: string;
  userId: string;
  label?: string;
  sharedWithSpace?: boolean;
  identityClaims?: Record<string, unknown>;
  /** The manifest's `source` block; absent, the AFPS default (`none`). */
  manifestSource?: Record<string, unknown>;
}): Promise<string> {
  const home = opts.spaceId ?? opts.originSpaceId;
  await seedPackage({
    id: opts.integrationId,
    orgId: opts.orgId,
    type: "integration",
    source: "local",
    // The connection's auth must be declared, or the context drops the connection.
    draftManifest: {
      name: opts.integrationId,
      version: "0.1.0",
      type: "integration",
      description: "Test agent",
      auths: { google: {} },
      ...(opts.manifestSource ? { source: opts.manifestSource } : {}),
    },
  }).catch(() => undefined); // already seeded by an earlier connection of the integration
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: opts.integrationId,
      authKey: "google",
      accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
      orgId: opts.orgId,
      spaceId: opts.spaceId,
      originSpaceId: opts.spaceId ? null : (opts.originSpaceId ?? null),
      userId: opts.userId,
      credentialsEncrypted: "x",
      scopesGranted: ["openid", "email"],
      label: opts.label ?? `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      createdAt: new Date(Date.now() - 3_600_000 + 1000 * seededConnections++),
      ...(opts.identityClaims ? { identityClaims: opts.identityClaims } : {}),
    })
    .returning({ id: integrationConnections.id });
  await seedShares(row!.id, opts.sharedWithSpace && home ? [home] : []);
  return row!.id;
}

describe("Me API (/api/me)", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  describe("GET /api/me/orgs", () => {
    it("returns the orgs the cookie-session caller belongs to", async () => {
      const ctx = await createTestContext({ orgName: "Acme" });

      // Crucially: NO X-Org-Id header — `/api/me/orgs` is the prerequisite
      // to picking one. If `requireOrgContext` was wrongly applied to this
      // route, this request would 400 with `missing_org_context`.
      const res = await app.request("/api/me/orgs", {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ id: string; name: string; slug: string; role: string }>;
      };
      expect(body.data).toBeArray();
      const found = body.data.find((o) => o.id === ctx.orgId);
      expect(found).toBeDefined();
      expect(found?.name).toBe("Acme");
      expect(found?.role).toBe("owner");
    });

    it("carries each org's icon and color, as GET /api/orgs does", async () => {
      const ctx = await createTestContext({ orgSlug: "icon-me-org" });
      await db
        .update(organizations)
        .set({ icon: "emoji:🧠", color: "violet" })
        .where(eq(organizations.id, ctx.orgId));

      const res = await app.request("/api/me/orgs", { headers: { Cookie: ctx.cookie } });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ id: string; icon: unknown; color: unknown }>;
      };
      const found = body.data.find((o) => o.id === ctx.orgId);
      expect(found?.icon).toBe("emoji:🧠");
      expect(found?.color).toBe("violet");
    });

    it("carries a null icon and color when none is set", async () => {
      const ctx = await createTestContext({ orgSlug: "plain-me-org" });

      const res = await app.request("/api/me/orgs", { headers: { Cookie: ctx.cookie } });

      const body = (await res.json()) as { data: Array<Record<string, unknown>> };
      const found = body.data.find((o) => o.id === ctx.orgId);
      expect(found).toMatchObject({ icon: null, color: null });
    });

    it("returns every org the user is a member of", async () => {
      const user = await createTestUser();
      const { org: orgA } = await createTestOrg(user.id, { slug: "first-org" });
      const { org: orgB } = await createTestOrg(user.id, { slug: "second-org" });

      const res = await app.request("/api/me/orgs", {
        headers: { Cookie: user.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ id: string }> };
      const ids = body.data.map((o) => o.id);
      expect(ids).toContain(orgA.id);
      expect(ids).toContain(orgB.id);
    });

    it("returns an empty list for a fresh user with no memberships", async () => {
      const user = await createTestUser();

      const res = await app.request("/api/me/orgs", {
        headers: { Cookie: user.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown[] };
      expect(body.data).toEqual([]);
    });

    it("API key sees ONLY its bound org even when the creator belongs to many", async () => {
      const ctx = await createTestContext({ orgSlug: "bound-org" });
      // Creator is also a member of a second org.
      await createTestOrg(ctx.user.id, { slug: "other-org" });

      const apiKey = await seedApiKey({
        createdBy: ctx.user.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        scopes: [],
      });

      const res = await app.request("/api/me/orgs", {
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ id: string; slug: string }> };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.id).toBe(ctx.orgId);
      expect(body.data[0]?.slug).toBe("bound-org");
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/me/orgs");
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/me/invitations", () => {
    let ctx: TestContext;
    beforeEach(async () => {
      ctx = await createTestContext({ orgSlug: "inviting-org" });
    });

    async function list(headers: Record<string, string>) {
      const res = await app.request("/api/me/invitations", { headers });
      const body = (await res.json()) as {
        data: Array<{
          id: string;
          expiresAt: string;
          org: { id: string; name: string; icon: string | null; color: string | null };
          role: string;
          inviter_name: string | null;
        }>;
      };
      return { status: res.status, data: body.data };
    }

    it("lists the pending invitation of a verified, org-less account, without X-Org-Id", async () => {
      const invitee = await createTestUser({ emailVerified: true });
      await db
        .update(profiles)
        .set({ displayName: "Inviter Display" })
        .where(eq(profiles.id, ctx.user.id));
      await db
        .update(organizations)
        .set({ name: "Inviting Org", icon: "emoji:🚀", color: "blue" })
        .where(eq(organizations.id, ctx.orgId));
      const inv = await seedInvitation({
        orgId: ctx.orgId,
        email: invitee.email,
        invitedBy: ctx.user.id,
        role: "admin",
      });

      const { status, data } = await list({ Cookie: invitee.cookie });

      expect(status).toBe(200);
      expect(data).toEqual([
        {
          id: inv.id,
          expiresAt: expect.any(String),
          org: { id: ctx.orgId, name: "Inviting Org", icon: "emoji:🚀", color: "blue" },
          role: "admin",
          inviter_name: "Inviter Display",
        },
      ]);
    });

    it("lists nothing while the address is unverified", async () => {
      const invitee = await createTestUser({ emailVerified: false });
      await seedInvitation({ orgId: ctx.orgId, email: invitee.email, invitedBy: ctx.user.id });

      const { status, data } = await list({ Cookie: invitee.cookie });

      expect(status).toBe(200);
      expect(data).toEqual([]);
    });

    it("lists the usable invitation alone, beside expired, cancelled, accepted and someone else's", async () => {
      const invitee = await createTestUser({ emailVerified: true });
      const other = await createTestOrg(ctx.user.id, { slug: "other-inviting-org" });
      const usable = await createTestOrg(ctx.user.id, { slug: "usable-inviting-org" });
      await seedInvitation({
        orgId: ctx.orgId,
        email: invitee.email,
        expiresAt: new Date(Date.now() - 1000),
      });
      await seedInvitation({ orgId: other.org.id, email: invitee.email, status: "cancelled" });
      await seedInvitation({ orgId: other.org.id, email: invitee.email, status: "accepted" });
      await seedInvitation({ orgId: ctx.orgId, email: "someone-else@test.com" });
      const pending = await seedInvitation({ orgId: usable.org.id, email: invitee.email });

      const { data } = await list({ Cookie: invitee.cookie });

      expect(data.map((item) => item.id)).toEqual([pending.id]);
    });

    it("matches the address whatever its case", async () => {
      const invitee = await createTestUser({ emailVerified: true, email: "mixed-case@test.com" });
      await db.update(user).set({ email: "Mixed-Case@Test.com" }).where(eq(user.id, invitee.id));
      const inv = await seedInvitation({ orgId: ctx.orgId, email: "mixed-case@test.com" });

      const { data } = await list({ Cookie: invitee.cookie });

      expect(data.map((item) => item.id)).toEqual([inv.id]);
    });

    it("lists the newest invitation first", async () => {
      const invitee = await createTestUser({ emailVerified: true });
      const other = await createTestOrg(ctx.user.id, { slug: "older-inviting-org" });
      const older = await seedInvitation({
        orgId: other.org.id,
        email: invitee.email,
        createdAt: new Date(Date.now() - 60_000),
      });
      const newer = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });

      const { data } = await list({ Cookie: invitee.cookie });

      expect(data.map((item) => item.id)).toEqual([newer.id, older.id]);
    });

    it("names no inviter once that account is gone", async () => {
      const invitee = await createTestUser({ emailVerified: true });
      await seedInvitation({ orgId: ctx.orgId, email: invitee.email, invitedBy: null });

      const { data } = await list({ Cookie: invitee.cookie });

      expect(data[0]?.inviter_name).toBeNull();
    });

    it("addresses an invitation by id, never listing its token, and stops listing it once accepted", async () => {
      const invitee = await createTestUser({ emailVerified: true });
      await seedInvitation({ orgId: ctx.orgId, email: invitee.email, invitedBy: ctx.user.id });
      const { data } = await list({ Cookie: invitee.cookie });

      expect(data[0]).not.toHaveProperty("token");
      const accept = await app.request(`/api/me/invitations/${data[0]!.id}/accept`, {
        method: "POST",
        headers: { Cookie: invitee.cookie },
      });

      expect(accept.status).toBe(200);
      expect(((await accept.json()) as { id: string }).id).toBe(ctx.orgId);
      expect((await list({ Cookie: invitee.cookie })).data).toEqual([]);
    });

    // Every other door: `modules/mcp/test/integration/pending-invitations-doors.test.ts`.
    it("refuses an API key with dashboard_session_required", async () => {
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, ctx.user.id));
      const elsewhere = await createTestContext({ orgSlug: "elsewhere-org" });
      await seedInvitation({ orgId: elsewhere.orgId, email: ctx.user.email });
      const apiKey = await seedApiKey({
        createdBy: ctx.user.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        scopes: [],
      });

      const res = await app.request("/api/me/invitations", {
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });

      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("dashboard_session_required");
      expect((await list({ Cookie: ctx.cookie })).data).toHaveLength(1);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/me/invitations");
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/me/context", () => {
    let ctx: TestContext;
    beforeEach(async () => {
      ctx = await createTestContext();
    });

    it("returns identity, org role, and usable integrations (own + org-shared), space-scoped", async () => {
      // Own connection in the current space → source "own".
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/gmail",
        userId: ctx.user.id,
      });

      // Connection owned by ANOTHER user but shared with the org, same space → "shared".
      const other = await createTestUser();
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/clickup",
        userId: other.id,
        sharedWithSpace: true,
      });

      // Connection in a DIFFERENT space of the same org → must NOT appear.
      const otherSpace = await seedSpace({ orgId: ctx.orgId });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: otherSpace.id,
        integrationId: "@ctx/other-space",
        userId: ctx.user.id,
      });

      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/gmail");
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/clickup");

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        user: { id: string; name: string | null; email: string | null };
        org: { id: string; role: string };
        connections: { integration_package_id: string; name: string; source: string }[];
      };

      expect(body.user.id).toBe(ctx.user.id);
      expect(body.org.id).toBe(ctx.orgId);
      expect(body.org.role).toBe("owner");

      const byId = new Map(body.connections.map((c) => [c.integration_package_id, c]));
      expect(byId.get("@ctx/gmail")?.source).toBe("own");
      expect(byId.get("@ctx/clickup")?.source).toBe("shared");
      expect(byId.has("@ctx/other-space")).toBe(false);
    });

    it("says how each integration is reached (`source_kind`), active here or not", async () => {
      const kinds = {
        "@ctx/remote-mcp": { kind: "remote", url: "https://mcp.example.com/mcp" },
        "@ctx/local-mcp": { kind: "local", server: { type: "node", entry_point: "server.js" } },
        "@ctx/http-api": undefined,
      } as const;
      for (const [integrationId, manifestSource] of Object.entries(kinds)) {
        await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId,
          userId: ctx.user.id,
          manifestSource,
        });
      }
      // Two active, one not: the kind is said either way.
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/remote-mcp");
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/local-mcp");

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const { connections } = (await res.json()) as {
        connections: { integration_package_id: string; source_kind: string; active: boolean }[];
      };
      expect(
        connections.map((c) => [c.integration_package_id, c.source_kind, c.active]).sort(),
      ).toEqual([
        ["@ctx/http-api", "none", false],
        ["@ctx/local-mcp", "local", true],
        ["@ctx/remote-mcp", "remote", true],
      ]);
    });

    it("reads an integration's version and default tools off its published manifest, not its draft", async () => {
      const manifest = (version: string, defaultTools: string[]) => ({
        ...localIntegrationManifest({
          name: "@ctx/ahead",
          version,
          auths: { google: { type: "api_key" } },
        }),
        default_tools: defaultTools,
      });
      await seedPackage({
        id: "@ctx/ahead",
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: manifest("2.0.0", ["search", "draft_only"]),
      });
      await seedPublishedVersion("@ctx/ahead", "1.0.0", {
        manifest: manifest("1.0.0", ["search"]),
      });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/ahead",
        userId: ctx.user.id,
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/ahead");

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const { connections } = (await res.json()) as {
        connections: { version?: string; default_tools?: unknown }[];
      };
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({ version: "1.0.0", default_tools: ["search"] });
    });

    it("keeps a team-shared organization connection in its owner's personal context alone", async () => {
      const colleague = await memberContext(ctx, "member");
      const integrationId = "@ctx/shared-account";
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId,
        userId: ctx.user.id,
      });
      await db
        .update(integrationConnections)
        .set({ allTeamSpaces: true })
        .where(eq(integrationConnections.id, id));

      for (const person of [ctx, colleague]) {
        const space = await ensurePersonalSpaceFor(ctx.orgId, person.user.id);
        const res = await app.request("/api/me/context", {
          headers: authHeaders(person, { "X-Space-Id": space.id }),
        });
        expect(res.status).toBe(200);
        const { connections } = (await res.json()) as {
          connections: {
            integration_package_id: string;
            connections: { id: string; owned_by_actor: boolean }[];
          }[];
        };
        const account = connections.find((c) => c.integration_package_id === integrationId);
        if (person === ctx)
          expect(account?.connections).toContainEqual(
            expect.objectContaining({ id, owned_by_actor: true }),
          );
        else expect(account).toBeUndefined();
      }
    });

    it("flags needs_reconnection only when no usable connection of the integration is healthy", async () => {
      const flag = (id: string) =>
        db
          .update(integrationConnections)
          .set({ needsReconnection: true })
          .where(eq(integrationConnections.id, id));
      const broken = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/broken",
        userId: ctx.user.id,
      });
      await flag(broken);
      // Two connections of one integration, one broken: the integration stays healthy.
      const mixedBroken = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/mixed",
        userId: ctx.user.id,
      });
      await flag(mixedBroken);
      await db.insert(integrationConnections).values({
        integrationId: "@ctx/mixed",
        authKey: "google",
        accountId: "acct-second",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "x",
        scopesGranted: ["openid"],
        label: "Second",
      });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/healthy",
        userId: ctx.user.id,
      });
      for (const id of ["@ctx/broken", "@ctx/mixed", "@ctx/healthy"]) {
        await seedSpacePackage(ctx.defaultSpaceId, id);
      }

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      const body = (await res.json()) as {
        connections: { integration_package_id: string; needs_reconnection?: boolean }[];
      };
      const byId = new Map(body.connections.map((c) => [c.integration_package_id, c]));
      expect(byId.get("@ctx/broken")?.needs_reconnection).toBe(true);
      expect("needs_reconnection" in byId.get("@ctx/mixed")!).toBe(false);
      expect("needs_reconnection" in byId.get("@ctx/healthy")!).toBe(false);
    });

    describe("each integration lists the connections the caller may bind", () => {
      type Listed = {
        id: string;
        label: string;
        account_id: string;
        owned_by_actor: boolean;
        needs_reconnection: boolean;
      };
      const read = async () => {
        const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
        const body = (await res.json()) as {
          connections: { integration_package_id: string; connections: Listed[] }[];
        };
        return body.connections;
      };

      it("lists two connections of one integration by label, oldest first, a colleague's unshared one excluded", async () => {
        const first = await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: "@ctx/ssh",
          userId: ctx.user.id,
          label: "Prod server",
        });
        const second = await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: "@ctx/ssh",
          userId: ctx.user.id,
          label: "Staging server",
        });
        const colleague = await createTestUser();
        await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: "@ctx/ssh",
          userId: colleague.id,
          label: "Colleague private",
        });
        const sharedByColleague = await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: "@ctx/ssh",
          userId: colleague.id,
          label: "Colleague shared",
          sharedWithSpace: true,
        });
        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/ssh");

        const entry = (await read()).find((c) => c.integration_package_id === "@ctx/ssh")!;
        expect(entry.connections.map((c) => c.label)).toEqual([
          "Prod server",
          "Staging server",
          "Colleague shared",
        ]);
        expect(entry.connections.map((c) => c.id)).toEqual([first, second, sharedByColleague]);
        expect(entry.connections.map((c) => c.owned_by_actor)).toEqual([true, true, false]);
        expect(entry.connections[0]).toEqual({
          id: first,
          label: "Prod server",
          account_id: expect.any(String),
          owned_by_actor: true,
          needs_reconnection: false,
        });
        // Identical calls, identical payload.
        expect(await read()).toEqual(await read());
      });
    });

    describe("connections flags whether each integration is active in the space", () => {
      afterEach(() => {
        __resetSystemIntegrationsForTest();
      });

      type Listed = {
        integration_package_id: string;
        active: boolean;
        version?: string;
        default_tools?: unknown;
        connections: { id: string }[];
      };

      async function listedEntries(spaceId = ctx.defaultSpaceId): Promise<Listed[]> {
        const res = await app.request("/api/me/context", {
          headers: authHeaders(ctx, { "X-Space-Id": spaceId }),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as { connections: Listed[] }).connections;
      }

      /** The ids of the integrations ACTIVE in the space. */
      async function listedIntegrations(spaceId = ctx.defaultSpaceId) {
        return (await listedEntries(spaceId))
          .filter((c) => c.active)
          .map((c) => c.integration_package_id);
      }

      /** An org-scope connection (serving every space of the org) of the caller. */
      const seedOrgConnection = (integrationId: string) =>
        seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: ctx.defaultSpaceId,
          integrationId,
          userId: ctx.user.id,
        });

      it("lists an org-scope connection where its integration is not activated, as inactive", async () => {
        const connectionId = await seedOrgConnection("@ctx/twilio");
        const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
        await seedSpacePackage(team.id, "@ctx/twilio");

        const here = await listedEntries();
        expect(here.map((c) => [c.integration_package_id, c.active])).toEqual([
          ["@ctx/twilio", false],
        ]);
        // Nothing a run could bind, but the connection stays nameable.
        expect(here[0]!.version).toBeUndefined();
        expect(here[0]!.default_tools).toBeUndefined();
        expect(here[0]!.connections.map((c) => c.id)).toEqual([connectionId]);
        expect(
          (await listedEntries(team.id)).map((c) => [c.integration_package_id, c.active]),
        ).toEqual([["@ctx/twilio", true]]);
      });

      it("follows an activation row, never SYSTEM_INTEGRATIONS: inactive without a row, active once switched on, inactive when switched off", async () => {
        initSystemIntegrations([
          {
            id: "@ctx/system-mail",
            clients: [{ id: "mail-sys", auth_key: "oauth", client_id: "c", client_secret: "s" }],
          },
        ]);
        await seedOrgConnection("@ctx/system-mail");

        // Naming it in the env activates nothing.
        expect(await listedIntegrations()).toEqual([]);
        expect((await listedEntries()).map((c) => [c.integration_package_id, c.active])).toEqual([
          ["@ctx/system-mail", false],
        ]);

        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/system-mail");
        expect(await listedIntegrations()).toEqual(["@ctx/system-mail"]);

        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/system-mail", { enabled: false });
        expect(await listedIntegrations()).toEqual([]);
        expect((await listedEntries()).map((c) => [c.integration_package_id, c.active])).toEqual([
          ["@ctx/system-mail", false],
        ]);
      });

      it("sorts active and inactive entries together by integration id", async () => {
        await seedOrgConnection("@ctx/zeta");
        await seedOrgConnection("@ctx/alpha");
        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/zeta");
        expect((await listedEntries()).map((c) => [c.integration_package_id, c.active])).toEqual([
          ["@ctx/alpha", false],
          ["@ctx/zeta", true],
        ]);
      });

      it("lists the integrations GET /api/credential-proxy/connections lists", async () => {
        const manifest = (name: string) =>
          localIntegrationManifest({
            name,
            auths: {
              api: {
                type: "api_key",
                authorizedUris: ["https://api.example.com/**"],
                delivery: httpHeaderDelivery({ name: "X-Api-Key", field: "api_key" }),
              },
            },
          });
        await seedProxyIntegration(ctx, manifest("@ctx/active-a"));
        await seedProxyConnection(ctx, "@ctx/active-a", "api", { api_key: "k" });
        await seedProxyIntegration(ctx, manifest("@ctx/active-b"));
        await seedProxyConnection(ctx, "@ctx/active-b", "api", { api_key: "k" });
        await seedOrgConnection("@ctx/inactive");

        const res = await app.request("/api/credential-proxy/connections", {
          headers: authHeaders(ctx),
        });
        expect(res.status).toBe(200);
        const proxied = ((await res.json()) as { data: { integration_package_id: string }[] }).data
          .map((c) => c.integration_package_id)
          .sort();

        expect(proxied).toEqual(["@ctx/active-a", "@ctx/active-b"]);
        expect(await listedIntegrations()).toEqual(proxied);
      });
    });

    it("names the space it resolved, following X-Space-Id rather than the default", async () => {
      const read = async (spaceId: string) => {
        const res = await app.request("/api/me/context", {
          headers: authHeaders(ctx, { "X-Space-Id": spaceId }),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as { space: unknown }).space;
      };

      expect(await read(ctx.defaultSpaceId)).toEqual({
        id: ctx.defaultSpaceId,
        name: "Default",
        personal: false,
      });

      const team = await seedSpace({ orgId: ctx.orgId, name: "Sales" });
      expect(await read(team.id)).toEqual({ id: team.id, name: "Sales", personal: false });

      const mine = await seedSpace({
        orgId: ctx.orgId,
        name: "Mine",
        ownerUserId: ctx.user.id,
        visibility: "private",
      });
      expect(await read(mine.id)).toEqual({ id: mine.id, name: "Mine", personal: true });
    });

    it("lists runnable agents (enabled only) with invokable id and input flag", async () => {
      // Enabled installed agent → appears, takes_input from its input schema.
      await seedPackage({
        id: "@ctx/triage",
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        draftManifest: {
          name: "@ctx/triage",
          version: "0.1.0",
          type: "agent",
          display_name: "Triage",
          description: "Sorts email.",
          input: { schema: { type: "object", properties: { folder: { type: "string" } } } },
        },
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/triage");

      // Installed but disabled in the space → must NOT appear.
      await seedPackage({
        id: "@ctx/disabled",
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/disabled", { enabled: false });

      // Owned by the org but NOT installed in this space → must NOT appear.
      await seedPackage({
        id: "@ctx/uninstalled",
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
      });

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        agents: {
          data: {
            packageId: string;
            display_name: string;
            takes_input: boolean;
            published: boolean;
          }[];
          truncated: boolean;
          total: number;
        };
      };

      const ids = new Set(body.agents.data.map((a) => a.packageId));
      expect(ids.has("@ctx/triage")).toBe(true);
      expect(ids.has("@ctx/disabled")).toBe(false);
      expect(ids.has("@ctx/uninstalled")).toBe(false);
      const triage = body.agents.data.find((a) => a.packageId === "@ctx/triage");
      expect(triage?.display_name).toBe("Triage");
      expect(triage?.takes_input).toBe(true);
      // No `latest` dist-tag was seeded → draft-only agent → must run with version=draft.
      expect(triage?.published).toBe(false);
      expect(body.agents.truncated).toBe(false);
      expect(body.agents.total).toBe(body.agents.data.length);
    });

    it("says what each listed agent takes at the version a launch runs, not in its draft", async () => {
      const definition = (takes: Record<string, unknown>) => ({
        name: "@ctx/talker",
        version: "1.0.0",
        type: "agent",
        ...takes,
      });
      await seedPackage({
        id: "@ctx/talker",
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        draftManifest: definition({ _meta: { "dev.appstrate/interaction": { message: {} } } }),
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/talker");
      const listed = async () => {
        const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
        const body = (await res.json()) as { agents: { data: { packageId: string }[] } };
        return body.agents.data.find(({ packageId }) => packageId === "@ctx/talker");
      };
      expect(await listed()).toMatchObject({
        takes_input: false,
        message: { required: false, attachments: false },
      });

      const input = { schema: { type: "object", properties: { topic: { type: "string" } } } };
      await seedPublishedVersion("@ctx/talker", "1.0.0", { manifest: definition({ input }) });
      expect(await listed()).toMatchObject({ takes_input: true, message: null });
    });

    it("names each listed agent's required integrations not active in the space", async () => {
      const integration = (name: string) =>
        localIntegrationManifest({
          name,
          auths: {
            api: {
              type: "api_key",
              authorizedUris: ["https://api.example.com/**"],
              delivery: httpHeaderDelivery({ name: "X-Api-Key", field: "api_key" }),
            },
          },
          tools_policy: { search: {} },
        });
      // Homed here with no row: placed, not active. `@ctx/svc-on` is switched on.
      for (const id of ["@ctx/svc-off", "@ctx/svc-optional", "@ctx/svc-on"]) {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          type: "integration",
          homeSpaceId: ctx.defaultSpaceId,
          draftManifest: integration(id),
        });
      }
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/svc-on");
      const agent = async (id: string, integrations: Record<string, boolean>) => {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          homeSpaceId: ctx.defaultSpaceId,
          draftManifest: {
            name: id,
            version: "0.1.0",
            type: "agent",
            schema_version: "0.2",
            dependencies: {
              integrations: Object.fromEntries(Object.keys(integrations).map((i) => [i, "^1.0.0"])),
            },
            integrations_configuration: Object.fromEntries(
              Object.entries(integrations).map(([i, required]) => [
                i,
                { tools: ["search"], required },
              ]),
            ),
          },
        });
        await seedSpacePackage(ctx.defaultSpaceId, id);
      };
      await agent("@ctx/blocked", {
        "@ctx/svc-off": true,
        "@ctx/svc-optional": false,
        "@ctx/svc-on": true,
      });
      await agent("@ctx/ready", { "@ctx/svc-on": true });
      // Its draft is ready, but its published version — what a selector-less launch runs — is not.
      await agent("@ctx/published-blocked", { "@ctx/svc-on": true });
      await seedPublishedVersion("@ctx/published-blocked", "1.0.0", {
        manifest: {
          name: "@ctx/published-blocked",
          version: "1.0.0",
          type: "agent",
          schema_version: "0.2",
          dependencies: { integrations: { "@ctx/svc-off": "^1.0.0" } },
          integrations_configuration: { "@ctx/svc-off": { tools: ["search"], required: true } },
        },
      });

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        agents: { data: { packageId: string; inactive_required_integrations: string[] }[] };
      };
      const byId = new Map(
        body.agents.data.map((a) => [a.packageId, a.inactive_required_integrations]),
      );
      expect(byId.get("@ctx/blocked")).toEqual(["@ctx/svc-off"]);
      expect(byId.get("@ctx/ready")).toEqual([]);
      expect(byId.get("@ctx/published-blocked")).toEqual(["@ctx/svc-off"]);
    });

    it("lists installed skills (enabled only) with attachable id and version", async () => {
      // Enabled installed skill → appears with its manifest version.
      await seedPackage({
        id: "@ctx/web-research",
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: ctx.defaultSpaceId,
        draftManifest: {
          name: "@ctx/web-research",
          version: "1.2.0",
          type: "skill",
          display_name: "Web Research",
          description: "Searches the web.",
        },
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/web-research");

      // Installed but disabled in the space → must NOT appear.
      await seedPackage({
        id: "@ctx/skill-disabled",
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: ctx.defaultSpaceId,
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/skill-disabled", { enabled: false });

      // Owned by the org but NOT installed in this space → must NOT appear.
      await seedPackage({
        id: "@ctx/skill-uninstalled",
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: ctx.defaultSpaceId,
      });

      const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        skills: {
          data: { packageId: string; display_name: string; version: string | null }[];
          truncated: boolean;
          total: number;
        };
      };

      const ids = new Set(body.skills.data.map((s) => s.packageId));
      expect(ids.has("@ctx/web-research")).toBe(true);
      expect(ids.has("@ctx/skill-disabled")).toBe(false);
      expect(ids.has("@ctx/skill-uninstalled")).toBe(false);
      const skill = body.skills.data.find((s) => s.packageId === "@ctx/web-research");
      expect(skill?.display_name).toBe("Web Research");
      expect(skill?.version).toBe("1.2.0");
      expect(body.skills.truncated).toBe(false);
    });

    it("lists agents and skills whole by id, or withholds them past the cap", async () => {
      // A system agent sorts by its id (last here), not ahead of the org's own.
      await seedPackage({ id: "@zsys/agent", orgId: null, source: "system" });
      const seedActive = async (id: string, type: "agent" | "skill") => {
        await seedPackage({ id, orgId: ctx.orgId, type, homeSpaceId: ctx.defaultSpaceId });
        await seedSpacePackage(ctx.defaultSpaceId, id);
      };
      for (const n of ["b", "a"]) await seedActive(`@ctx/${n}`, "agent");
      const read = async () =>
        (await (await app.request("/api/me/context", { headers: authHeaders(ctx) })).json()) as {
          agents: { data: { packageId: string }[]; truncated: boolean; total: number };
          skills: { data: { packageId: string }[]; truncated: boolean; total: number };
        };

      const whole = await read();
      expect(whole.agents.data.map((a) => a.packageId)).toEqual([
        "@ctx/a",
        "@ctx/b",
        "@zsys/agent",
      ]);

      // 15 is the cap: 16 active agents and 16 active skills list none of theirs.
      for (let i = 0; i < 13; i++) await seedActive(`@ctx/agent-${i}`, "agent");
      for (let i = 0; i < 16; i++) await seedActive(`@ctx/skill-${i}`, "skill");
      const capped = await read();
      expect(capped.agents).toEqual({ data: [], truncated: true, total: 16 });
      expect(capped.skills).toEqual({ data: [], truncated: true, total: 16 });
    });

    it("answers with identity and org role alone when the request names no space", async () => {
      const res = await app.request("/api/me/context", {
        headers: { Cookie: ctx.cookie, "X-Org-Id": ctx.orgId },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["org", "user"]);
      expect(body.user).toMatchObject({ id: ctx.user.id });
      expect(body.org).toMatchObject({ id: ctx.orgId, role: "owner" });
    });

    it("names the organization for an API key, which resolves past org context", async () => {
      const apiKey = await seedApiKey({
        createdBy: ctx.user.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        scopes: [],
      });
      const res = await app.request("/api/me/context", {
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { org: { name: string; slug: string } };
      expect(body.org).toMatchObject({ name: ctx.org.name, slug: ctx.org.slug });
    });

    it("lists the active integrations that need a connection the caller lacks, and only those", async () => {
      const seedIntegration = async (id: string, auths: Record<string, unknown>) =>
        seedPackage({
          id,
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: {
            name: id,
            version: "0.1.0",
            type: "integration",
            description: "",
            auths,
          },
        });
      // Connected and active: usable, so `connections`, never `connectable_integrations`.
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ctx/gmail",
        userId: ctx.user.id,
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/gmail");
      // Active, declares an auth, no connection: connectable.
      await seedIntegration("@ctx/slack", { oauth: {} });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/slack");
      // Active but needs no connection.
      await seedIntegration("@ctx/open", {});
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/open");
      // Declares an auth but switched off here.
      await seedIntegration("@ctx/off", { oauth: {} });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/off", { enabled: false });
      // Active in another space only.
      const otherSpace = await seedSpace({ orgId: ctx.orgId });
      await seedIntegration("@ctx/elsewhere", { oauth: {} });
      await seedSpacePackage(otherSpace.id, "@ctx/elsewhere");

      const read = async (headers: Record<string, string>) => {
        const res = await app.request("/api/me/context", { headers });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          connectable_integrations: { data: string[]; truncated: boolean; total: number };
        };
      };
      const expected = (body: Awaited<ReturnType<typeof read>>) => {
        expect(body.connectable_integrations.data).toContain("@ctx/slack");
        for (const id of ["@ctx/gmail", "@ctx/open", "@ctx/off", "@ctx/elsewhere"]) {
          expect(body.connectable_integrations.data).not.toContain(id);
        }
        expect(body.connectable_integrations.truncated).toBe(false);
        expect(body.connectable_integrations.total).toBe(body.connectable_integrations.data.length);
      };
      expected(await read(authHeaders(ctx)));
      // A space API key reads the same, under the same pair of grants.
      const key = await seedApiKey({
        createdBy: ctx.user.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        scopes: ["integrations:read", "integrations:connect"],
      });
      expected(await read({ Authorization: `Bearer ${key.rawKey}` }));
      // Without `integrations:read` (nothing disclosed) or `integrations:connect` (no connect
      // flow to offer) the list is empty.
      for (const scopes of [["agents:run"], ["integrations:read"]]) {
        const blind = await seedApiKey({
          createdBy: ctx.user.id,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          scopes,
        });
        const none = await read({ Authorization: `Bearer ${blind.rawKey}` });
        expect(none.connectable_integrations).toEqual({ data: [], truncated: false, total: 0 });
      }
    });

    it("judges connectable integrations on the published manifest and the space's lock", async () => {
      const auths = {
        api: {
          type: "api_key" as const,
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({ name: "X-Api-Key", field: "api_key" }),
        },
      };
      const seedIntegration = async (id: string, draftAuths: Record<string, unknown>) => {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: { name: id, version: "0.1.0", type: "integration", auths: draftAuths },
        });
        await seedSpacePackage(ctx.defaultSpaceId, id);
      };
      // The published version declares the auth its draft dropped: what runs here needs one.
      await seedIntegration("@ctx/pub-auth", {});
      await seedPublishedVersion("@ctx/pub-auth", "1.0.0", {
        manifest: localIntegrationManifest({ name: "@ctx/pub-auth", auths }) as never,
      });
      // The draft adds an auth the published version lacks: nothing would bind it here.
      await seedIntegration("@ctx/draft-auth", { oauth: {} });
      await seedPublishedVersion("@ctx/draft-auth", "1.0.0", {
        manifest: localIntegrationManifest({ name: "@ctx/draft-auth", auths: {} }) as never,
      });
      // The space locks members' own connections to it.
      await seedIntegration("@ctx/locked", { oauth: {} });
      await seedSpacePackage(ctx.defaultSpaceId, "@ctx/locked", { blockUserConnections: true });

      const read = async (headers: Record<string, string>) => {
        const res = await app.request("/api/me/context", { headers });
        expect(res.status).toBe(200);
        return ((await res.json()) as { connectable_integrations: { data: string[] } })
          .connectable_integrations.data;
      };
      // The owner governs the space's integrations: the lock does not stop them connecting.
      expect(await read(authHeaders(ctx))).toEqual(
        expect.arrayContaining(["@ctx/pub-auth", "@ctx/locked"]),
      );
      expect(await read(authHeaders(ctx))).not.toContain("@ctx/draft-auth");
      const member = await memberContext(ctx, "member", "operator");
      const memberList = await read(authHeaders(member));
      expect(memberList).toContain("@ctx/pub-auth");
      expect(memberList).not.toContain("@ctx/locked");
    });

    describe("connectable_integrations", () => {
      const seedActive = async (id: string, draftManifest: Record<string, unknown>) => {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: { name: id, version: "0.1.0", type: "integration", ...draftManifest },
        });
        await seedSpacePackage(ctx.defaultSpaceId, id);
      };
      const read = async () => {
        const res = await app.request("/api/me/context", { headers: authHeaders(ctx) });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          connectable_integrations: { data: string[]; truncated: boolean; total: number };
        };
      };

      it("keeps only integrations a connect flow can start for", async () => {
        // Runtime-bound: the platform wires it, nobody connects it.
        await seedActive("@ctx/bound", {
          auths: { key: { type: "api_key" } },
          _meta: { "dev.appstrate/platform": {} },
        });
        // oauth2 with no client of any kind: the connect would be refused.
        await seedActive("@ctx/no-client", { auths: { o: { type: "oauth2" } } });
        // oauth2 with a client registered for the org: connectable.
        await seedActive("@ctx/registered", { auths: { o: { type: "oauth2" } } });
        await db.insert(integrationOauthClients).values({
          orgId: ctx.orgId,
          allTeamSpaces: true,
          integrationId: "@ctx/registered",
          authKey: "o",
          clientId: "client",
          clientSecretEncrypted: encryptCredentials({ client_secret: "s" }),
          isDefault: true,
        });
        // A non-oauth2 auth needs no client.
        await seedActive("@ctx/api-key", { auths: { k: { type: "api_key" } } });
        // Its only connection needs reconnection: listed under `connections`, not here.
        const broken = await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: "@ctx/broken",
          userId: ctx.user.id,
        });
        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/broken");
        await db
          .update(integrationConnections)
          .set({ needsReconnection: true })
          .where(eq(integrationConnections.id, broken));

        const body = await read();
        expect(body.connectable_integrations).toEqual({
          data: ["@ctx/api-key", "@ctx/registered"],
          truncated: false,
          total: 2,
        });
      });

      it("lists in id order, whatever the seeding order", async () => {
        for (const id of ["@ctx/c", "@ctx/a", "@ctx/b"]) {
          await seedActive(id, { auths: { k: { type: "api_key" } } });
        }
        expect((await read()).connectable_integrations.data).toEqual([
          "@ctx/a",
          "@ctx/b",
          "@ctx/c",
        ]);
      });

      it("withholds the whole list past the cap, never a prefix", async () => {
        for (let i = 0; i < 16; i++) {
          await seedActive(`@ctx/n${String(i).padStart(2, "0")}`, {
            auths: { k: { type: "api_key" } },
          });
        }
        expect((await read()).connectable_integrations).toEqual({
          data: [],
          truncated: true,
          total: 16,
        });
      });
    });

    describe("unauthenticated_integrations", () => {
      type Entry = {
        integration_package_id: string;
        name: string;
        source_kind: "remote" | "local" | "none";
        published: boolean;
        version?: string;
        default_tools?: string[] | "*";
      };
      const seedActive = async (id: string, draftManifest: Record<string, unknown>) => {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: { name: id, version: "0.1.0", type: "integration", ...draftManifest },
        });
        await seedSpacePackage(ctx.defaultSpaceId, id);
      };
      const read = async (headers: Record<string, string> = authHeaders(ctx)) => {
        const res = await app.request("/api/me/context", { headers });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          connections: { integration_package_id: string }[];
          connectable_integrations: { data: string[] };
          unauthenticated_integrations: { data: Entry[]; truncated: boolean; total: number };
        };
      };

      it("names the active integrations that declare no auths, which no other list holds", async () => {
        // Draft only: the draft governs, and says so.
        await seedActive("@ctx/open-draft", { display_name: "Open draft", default_tools: "*" });
        // Published: the published manifest governs, whatever the draft became.
        await seedActive("@ctx/open-pub", { auths: { k: { type: "api_key" } } });
        await seedPublishedVersion("@ctx/open-pub", "1.2.0", {
          manifest: {
            ...localIntegrationManifest({ name: "@ctx/open-pub", version: "1.2.0", auths: {} }),
            auths: undefined,
            default_tools: ["search"],
          } as never,
        });
        // Declares an auth: connectable, not unauthenticated.
        await seedActive("@ctx/keyed", { auths: { k: { type: "api_key" } } });
        // Runtime-bound: the platform wires it into runs, nobody picks it.
        await seedActive("@ctx/bound", { _meta: { "dev.appstrate/platform": {} } });
        // The run's workspace (a sandbox): part of every run, nobody picks or connects it.
        await seedActive("@ctx/box", {
          _meta: {
            "dev.appstrate/workspace": { mount: "/workspace", access: "rw" },
            "dev.appstrate/runner": { sized: true },
          },
        });
        // Declares no auths but is switched off here.
        await seedPackage({
          id: "@ctx/open-off",
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: { name: "@ctx/open-off", version: "0.1.0", type: "integration" },
        });
        await seedSpacePackage(ctx.defaultSpaceId, "@ctx/open-off", { enabled: false });

        const body = await read();
        expect(body.unauthenticated_integrations).toEqual({
          data: [
            {
              integration_package_id: "@ctx/open-draft",
              name: "Open draft",
              source_kind: "none",
              published: false,
              version: "0.1.0",
              default_tools: "*",
            },
            {
              integration_package_id: "@ctx/open-pub",
              name: "@ctx/open-pub",
              source_kind: "local",
              published: true,
              version: "1.2.0",
              default_tools: ["search"],
            },
          ],
          truncated: false,
          total: 2,
        });
        expect(body.connectable_integrations.data).toEqual(["@ctx/keyed"]);
        expect(body.connections).toEqual([]);
      });

      it("needs integrations:read alone", async () => {
        await seedActive("@ctx/open", {});
        const keyWith = async (scopes: string[]) =>
          (
            await seedApiKey({
              createdBy: ctx.user.id,
              orgId: ctx.orgId,
              spaceId: ctx.defaultSpaceId,
              scopes,
            })
          ).rawKey;
        const reader = await read({
          Authorization: `Bearer ${await keyWith(["integrations:read"])}`,
        });
        expect(
          reader.unauthenticated_integrations.data.map((e) => e.integration_package_id),
        ).toEqual(["@ctx/open"]);
        const blind = await read({
          Authorization: `Bearer ${await keyWith(["integrations:connect"])}`,
        });
        expect(blind.unauthenticated_integrations).toEqual({
          data: [],
          truncated: false,
          total: 0,
        });
      });

      it("names an integration whose connection is optional while none of its connections is in reach", async () => {
        const id = "@ctx/optional";
        await seedActive(id, {
          source: {
            kind: "remote",
            remote: { url: "http://127.0.0.1:9/mcp", transport: "streamable-http" },
          },
          // The auth `seedConnectionFor` connects.
          auths: { google: { type: "api_key" } },
          _meta: { "dev.appstrate/connection": { requirement: "optional" } },
        });
        // No connection-create permission: no other list could name it.
        const { rawKey } = await seedApiKey({
          createdBy: ctx.user.id,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          scopes: ["integrations:read", "credential-proxy:call-own"],
        });
        const headers = { Authorization: `Bearer ${rawKey}` };
        const before = await read(headers);
        expect(before.unauthenticated_integrations.data).toEqual([
          expect.objectContaining({ integration_package_id: id, source_kind: "remote" }),
        ]);
        expect(before.connections).toEqual([]);
        expect(before.connectable_integrations.data).toEqual([]);

        await seedConnectionFor({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: id,
          userId: ctx.user.id,
        });
        const after = await read(headers);
        expect(after.unauthenticated_integrations.data).toEqual([]);
        expect(after.connections.map((e) => e.integration_package_id)).toEqual([id]);
      });

      it("withholds the whole list past the cap, never a prefix", async () => {
        for (let i = 0; i < 16; i++) {
          await seedActive(`@ctx/n${String(i).padStart(2, "0")}`, {});
        }
        expect((await read()).unauthenticated_integrations).toEqual({
          data: [],
          truncated: true,
          total: 16,
        });
      });

      it("reads a remote one's tools from the stored listing, never from its server", async () => {
        const id = "@ctx/remote";
        // A closed port: reading it would fail, and the counts below would not exist.
        await seedActive(id, {
          source: {
            kind: "remote",
            remote: { url: "http://127.0.0.1:9/mcp", transport: "streamable-http" },
          },
        });
        await seedActive("@ctx/local", { display_name: "Local" });
        const toolsOf = async () => {
          const { data } = (await read()).unauthenticated_integrations;
          return Object.fromEntries(
            data.map((entry) => [
              entry.integration_package_id,
              (entry as Entry & { tools?: unknown }).tools,
            ]),
          );
        };
        // Never listed, and not remote: nothing to count for either.
        expect(await toolsOf()).toEqual({
          "@ctx/local": undefined,
          [id]: { available: 0, pending_approval: 0, listed_at: null },
        });

        await recordToolSnapshot({
          orgId: ctx.orgId,
          packageId: id,
          connectionId: null,
          tools: ["search", "write"].map((name) => ({
            name,
            inputSchema: { type: "object" as const },
          })),
          truncated: false,
        });
        const [snapshot] = await readToolSnapshots({ orgId: ctx.orgId, packageId: id });
        expect((await toolsOf())[id]).toEqual({
          available: 0,
          pending_approval: 2,
          listed_at: snapshot!.listedAt.toISOString(),
        });

        const search = snapshot!.tools.find((tool) => tool.name === "search")!;
        await db.insert(integrationToolApprovals).values({
          orgId: ctx.orgId,
          packageId: id,
          toolName: "search",
          fingerprint: search.fingerprint,
          definition: search.definition!,
        });
        await db.insert(integrationToolBlocks).values({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          packageId: id,
          toolName: "write",
        });
        expect((await toolsOf())[id]).toMatchObject({ available: 1, pending_approval: 0 });
      });
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/me/context");
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/me/connections", () => {
    type Group = {
      kind: string;
      source_id: string;
      total_connections: number;
      connections: Array<{
        connection_id: string;
        kind: string;
        org: { id: string };
        access: { all_team_spaces: boolean; space_ids: string[] };
      }>;
    };

    it("returns the caller's integration connections grouped by source", async () => {
      const ctx = await createTestContext({ orgSlug: "conn-org" });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@conn/gmail",
        userId: ctx.user.id,
      });

      // Crosses orgs/spaces by design — must succeed WITHOUT X-Org-Id.
      const res = await app.request("/api/me/connections", {
        headers: { Cookie: ctx.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: "list"; data: Group[] };
      expect(body.object).toBe("list");
      const group = body.data.find((g) => g.source_id === "@conn/gmail");
      expect(group).toBeDefined();
      expect(group?.kind).toBe("integration");
      expect(group?.total_connections).toBe(1);
      expect(group?.connections[0]?.kind).toBe("integration");
      expect(group?.connections[0]?.access).toEqual({ all_team_spaces: false, space_ids: [] });
    });

    // Which lock wins is `integrations-connections-visibility.test.ts`'s; this route projects it.
    it("projects the lock an admin pin puts on a connection", async () => {
      const ctx = await createTestContext({ orgSlug: "lock-org" });
      const pinned = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@lock/pinned",
        userId: ctx.user.id,
        sharedWithSpace: true,
      });
      await seedPackage({ id: "@lock/agent", orgId: ctx.orgId, type: "agent", source: "local" });
      await db.insert(integrationPins).values({
        spaceId: ctx.defaultSpaceId,
        packageId: "@lock/agent",
        integrationId: "@lock/pinned",
        userId: null,
        connectionIds: [pinned],
      });

      const res = await app.request("/api/me/connections", { headers: { Cookie: ctx.cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ connections: Array<{ connection_id: string; locked_by: string | null }> }>;
      };
      expect(body.data.flatMap((g) => g.connections)).toEqual([
        expect.objectContaining({
          connection_id: pinned,
          locked_by: "admin_pin",
          locked_by_level: "space",
        }),
      ]);
    });

    // Claim keys are snake_case (AFPS identity keys): `account_email` wins
    // over `email`, and a camelCase `accountEmail` is not an identity key.
    it("derives identity from the snake_case account_email claim only", async () => {
      const ctx = await createTestContext({ orgSlug: "ident-org" });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@conn/snake",
        userId: ctx.user.id,
        identityClaims: { account_email: "ada@example.com", email: "other@example.com" },
      });
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@conn/camel",
        userId: ctx.user.id,
        identityClaims: { accountEmail: "ada@example.com", email: "other@example.com" },
      });

      const res = await app.request("/api/me/connections", { headers: { Cookie: ctx.cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ source_id: string; connections: Array<{ identity: string }> }>;
      };
      const identityOf = (id: string) =>
        body.data.find((g) => g.source_id === id)?.connections[0]?.identity;
      expect(identityOf("@conn/snake")).toBe("ada@example.com");
      expect(identityOf("@conn/camel")).toBe("other@example.com");
    });

    it("aggregates connections across multiple orgs the caller belongs to", async () => {
      const user = await createTestUser();
      const { org: orgA, defaultSpaceId: spaceA } = await createTestOrg(user.id, {
        slug: "org-aa",
      });
      const { org: orgB, defaultSpaceId: spaceB } = await createTestOrg(user.id, {
        slug: "org-bb",
      });
      await seedConnectionFor({
        orgId: orgA.id,
        spaceId: spaceA,
        integrationId: "@conn/a",
        userId: user.id,
      });
      await seedConnectionFor({
        orgId: orgB.id,
        spaceId: spaceB,
        integrationId: "@conn/b",
        userId: user.id,
      });

      const res = await app.request("/api/me/connections", {
        headers: { Cookie: user.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Group[] };
      const sourceIds = body.data.map((g) => g.source_id);
      expect(sourceIds).toContain("@conn/a");
      expect(sourceIds).toContain("@conn/b");
    });

    it("does not leak another user's connections", async () => {
      const ctx = await createTestContext({ orgSlug: "owner-org" });
      const other = await createTestUser();
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@conn/secret",
        userId: ctx.user.id,
      });

      const res = await app.request("/api/me/connections", {
        headers: { Cookie: other.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Group[] };
      expect(body.data.find((g) => g.source_id === "@conn/secret")).toBeUndefined();
    });

    // `reused_by_agents` is a claim about RUNS, so it counts the agents the
    // space is ACTIVE for — not the `space_packages` rows it happens to hold.
    it("counts only the agents the space RUNS in reused_by_agents", async () => {
      const ctx = await createTestContext({ orgSlug: "reuse-org" });
      const INTEGRATION = "@conn/reuse";
      await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: INTEGRATION,
        userId: ctx.user.id,
      });

      const declaring = (id: string): Record<string, unknown> => ({
        name: id,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: id,
        dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
      });

      for (const [id, home, enabled] of [
        ["@reuse/runs-here", ctx.defaultSpaceId, true],
        ["@reuse/switched-off", ctx.defaultSpaceId, false],
      ] as const) {
        await seedPackage({
          id,
          orgId: ctx.orgId,
          type: "agent",
          homeSpaceId: home,
          draftManifest: declaring(id),
        });
        await seedSpacePackage(ctx.defaultSpaceId, id, { enabled });
      }
      // Homed elsewhere and placed there only: it runs nowhere this connection serves.
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      await seedPackage({
        id: "@reuse/elsewhere",
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: elsewhere.id,
        draftManifest: declaring("@reuse/elsewhere"),
      });
      await seedSpacePackage(elsewhere.id, "@reuse/elsewhere");

      const res = await app.request("/api/me/connections", { headers: { Cookie: ctx.cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{
          source_id: string;
          connections: Array<{ reused_by_agents: number }>;
        }>;
      };
      const group = body.data.find((g) => g.source_id === INTEGRATION);
      expect(group?.connections[0]?.reused_by_agents).toBe(1);
    });

    it("lists an org-scoped connection with no space, its origin and the spaces it is shared into", async () => {
      const ctx = await createTestContext({ orgSlug: "orgrow-org" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@conn/org-row",
        userId: ctx.user.id,
      });
      await seedShares(id, [spaceB.id]);

      const res = await app.request("/api/me/connections", { headers: { Cookie: ctx.cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ connections: Array<Record<string, unknown>> }>;
      };
      expect(body.data.flatMap((g) => g.connections)).toEqual([
        expect.objectContaining({
          connection_id: id,
          scope: "org",
          space: null,
          origin_space: { id: ctx.defaultSpaceId, name: expect.any(String) },
          shared_spaces: [{ id: spaceB.id, name: "Bravo" }],
          org: { id: ctx.orgId, name: expect.any(String) },
        }),
      ]);
    });

    it("shows a key bound to a space only that space of a connection's reach", async () => {
      const ctx = await createTestContext({ orgSlug: "orgrow-bound" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: spaceB.id,
        integrationId: "@conn/bound-reach",
        userId: ctx.user.id,
      });
      await seedShares(id, [spaceB.id, ctx.defaultSpaceId]);
      // A key bound to a space lists only what the space runs.
      await seedSpacePackage(ctx.defaultSpaceId, "@conn/bound-reach");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read"],
      });

      const res = await app.request("/api/me/connections", {
        headers: { Authorization: `Bearer ${key.rawKey}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ connections: Array<Record<string, unknown>> }>;
      };
      expect(body.data.flatMap((g) => g.connections)).toEqual([
        expect.objectContaining({
          connection_id: id,
          origin_space: null,
          shared_spaces: [{ id: ctx.defaultSpaceId, name: expect.any(String) }],
        }),
      ]);
    });

    it("gives a key bound to a space the same shares on the space's connection list", async () => {
      const ctx = await createTestContext({ orgSlug: "orgrow-bound-list" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const integrationId = "@conn/bound-list";
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: spaceB.id,
        integrationId,
        userId: ctx.user.id,
      });
      await seedShares(id, [spaceB.id, ctx.defaultSpaceId]);
      // An org-level row reaches a key confined to a space only where its integration runs.
      await seedSpacePackage(ctx.defaultSpaceId, integrationId);
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read"],
      });
      const list = async (headers: Record<string, string>) => {
        const res = await app.request(`/api/integrations/${integrationId}/connections`, {
          headers,
        });
        expect(res.status, await res.clone().text()).toBe(200);
        return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
      };

      const asKey = await list({ Authorization: `Bearer ${key.rawKey}` });
      // Its origin lies outside the key's space: projected away like the shares there.
      expect(asKey).toEqual([
        expect.objectContaining({
          id,
          shared_here: true,
          shared_space_ids: [ctx.defaultSpaceId],
          origin_space_id: null,
        }),
      ]);
      const asOwner = await list(authHeaders(ctx));
      expect(asOwner).toEqual([
        expect.objectContaining({
          id,
          shared_space_ids: [spaceB.id, ctx.defaultSpaceId].toSorted(),
          origin_space_id: spaceB.id,
        }),
      ]);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/me/connections");
      expect(res.status).toBe(401);
    });
  });

  describe("PATCH /api/me/connections/:connectionId", () => {
    function patch(connectionId: string, headers: Record<string, string>, body: unknown) {
      return app.request(`/api/me/connections/${connectionId}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    function share(
      method: "PUT" | "DELETE",
      connectionId: string,
      headers: Record<string, string>,
      spaceId: string,
    ) {
      return app.request(`/api/me/connections/${connectionId}/shares/${spaceId}`, {
        method,
        headers,
      });
    }

    async function sharesOf(connectionId: string): Promise<string[]> {
      const rows = await db
        .select({ spaceId: integrationConnectionShares.spaceId })
        .from(integrationConnectionShares)
        .where(eq(integrationConnectionShares.connectionId, connectionId));
      return rows.map((row) => row.spaceId).toSorted();
    }

    it("lets the owner share with all spaces without an org header, preview still explicit", async () => {
      const ctx = await createTestContext({ orgSlug: "meall-org" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@meall/gmail",
        userId: ctx.user.id,
      });
      const shareAll = (headers: Record<string, string>) =>
        app.request(`/api/me/connections/${id}/access`, {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ all_team_spaces: true, space_ids: [] }),
        });

      // A role preview cannot ride the missing org context: it must name its org.
      const preview = await shareAll({ Cookie: ctx.cookie, "X-View-As": "org_role=member" });
      expect(preview.status).toBe(400);
      expect(((await preview.json()) as { code: string }).code).toBe("invalid_view_as");
      expect(await sharesOf(id)).toEqual([]);

      const done = await shareAll({ Cookie: ctx.cookie });
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ all_team_spaces: true, space_ids: [] });
      // Computed from the flag, no share row per team space.
      expect(await sharesOf(id)).toEqual([]);

      // An item withdrawal of a team space the axis covers is refused.
      const covered = await share("DELETE", id, { Cookie: ctx.cookie }, spaceB.id);
      expect(covered.status).toBe(409);
      expect(((await covered.json()) as { code: string }).code).toBe("space_covered_by_axis");
      const listed = await app.request("/api/integrations/@meall/gmail/connections", {
        headers: authHeaders(ctx),
      });
      const mine = (
        (await listed.json()) as { data: { id: string; shared_space_ids?: string[] }[] }
      ).data.find((row) => row.id === id);
      expect([...(mine?.shared_space_ids ?? [])].toSorted()).toEqual(
        [ctx.defaultSpaceId, spaceB.id].toSorted(),
      );
    });

    it("PUT …/access: the body is the whole access; the axis stands alone and clears the shares", async () => {
      const ctx = await createTestContext({ orgSlug: "meaccess-org" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@meaccess/gmail",
        userId: ctx.user.id,
      });
      const put = (body: unknown) =>
        app.request(`/api/me/connections/${id}/access`, {
          method: "PUT",
          headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      expect((await put({ all_team_spaces: true })).status).toBe(400);
      expect((await put({ space_ids: [] })).status).toBe(400);
      expect((await put({ all_team_spaces: true, space_ids: [], extra: 1 })).status).toBe(400);
      expect(
        (await put({ all_team_spaces: false, space_ids: [spaceB.id, spaceB.id] })).status,
      ).toBe(400);
      // A space that does not exist, as one the caller cannot name, is a 404; a personal space a
      // field problem on `space_ids`, the same answers as the package and client doors.
      expect((await put({ all_team_spaces: false, space_ids: ["spc_unknown"] })).status).toBe(404);
      const mine = await seedSpace({
        orgId: ctx.orgId,
        name: "Mine",
        ownerUserId: ctx.user.id,
        visibility: "private",
      });
      const personal = await put({ all_team_spaces: false, space_ids: [mine.id] });
      expect(personal.status).toBe(400);
      expect(await personal.json()).toMatchObject({
        code: "validation_failed",
        errors: [{ field: "space_ids[0]", code: "personal_space" }],
      });

      // The axis and a chosen space never stand together.
      const both = await put({ all_team_spaces: true, space_ids: [spaceB.id] });
      expect(both.status).toBe(400);
      expect(
        ((await both.json()) as { errors: { field: string }[] }).errors.map((e) => e.field),
      ).toEqual(["space_ids"]);
      expect(await sharesOf(id)).toEqual([]);

      expect((await put({ all_team_spaces: false, space_ids: [spaceB.id] })).status).toBe(200);
      const on = await put({ all_team_spaces: true, space_ids: [] });
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ all_team_spaces: true, space_ids: [] });
      expect(await sharesOf(id)).toEqual([]);
      // The account list answers the access in the shape the PUT takes.
      const listed = (await (
        await app.request("/api/me/connections", { headers: { Cookie: ctx.cookie } })
      ).json()) as {
        data: { connections: { connection_id: string; access: unknown }[] }[];
      };
      expect(
        listed.data.flatMap((g) => g.connections).find((c) => c.connection_id === id)?.access,
      ).toEqual({ all_team_spaces: true, space_ids: [] });
      // Under the axis, a single space is neither added nor withdrawn.
      for (const method of ["PUT", "DELETE"] as const) {
        const item = await share(method, id, { Cookie: ctx.cookie }, spaceB.id);
        expect(item.status).toBe(409);
        expect(((await item.json()) as { code: string }).code).toBe("space_covered_by_axis");
      }
      expect(await sharesOf(id)).toEqual([]);

      const left = await put({ all_team_spaces: false, space_ids: [ctx.defaultSpaceId] });
      expect(left.status).toBe(200);
      expect(await left.json()).toEqual({
        all_team_spaces: false,
        space_ids: [ctx.defaultSpaceId],
      });
      expect(await sharesOf(id)).toEqual([ctx.defaultSpaceId]);
      const events = await db
        .select({ action: auditEvents.action, spaceId: auditEvents.spaceId })
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, id));
      const where = (action: string) =>
        events.filter((e) => e.action === action).map((e) => e.spaceId);
      // The org connection has no home space: its access change is recorded in the organization.
      expect(where("integration.connection.access_changed")).toEqual([null, null, null]);
      expect(where("integration.connection.space_left")).toEqual([spaceB.id]);
      expect(where("integration.connection.share_added")).toEqual([]);
    });

    it("lets the owner rename an org-scoped connection and share it, without a space header", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-org" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@mepatch/gmail",
        userId: ctx.user.id,
      });

      const res = await patch(id, { Cookie: ctx.cookie }, { label: "Work" });
      expect(res.status).toBe(200);
      // A rename is no reconnect.
      expect(await res.json()).toMatchObject({ label: "Work", reconnected_at: null });

      for (const spaceId of [ctx.defaultSpaceId, spaceB.id]) {
        expect((await share("PUT", id, { Cookie: ctx.cookie }, spaceId)).status).toBe(204);
      }
      expect(await sharesOf(id)).toEqual([ctx.defaultSpaceId, spaceB.id].toSorted());
      // Nor is a share.
      const [stored] = await db
        .select({ reconnectedAt: integrationConnections.reconnectedAt })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, id));
      expect(stored!.reconnectedAt).toBeNull();

      // The pair the access door writes, in the connection's org (a cookie session has no org context):
      // one `space_entered` per target, and the change in the organization (the row has no home).
      const audits = await db
        .select({
          action: auditEvents.action,
          orgId: auditEvents.orgId,
          spaceId: auditEvents.spaceId,
          after: auditEvents.after,
        })
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, id));
      const added = audits.filter((a) => a.action === "integration.connection.space_entered");
      expect(added.map((a) => (a.after as { spaceId: string }).spaceId).toSorted()).toEqual(
        [ctx.defaultSpaceId, spaceB.id].toSorted(),
      );
      // Each recorded in the space it opens.
      for (const a of added) expect(a.spaceId).toBe((a.after as { spaceId: string }).spaceId);
      expect(
        audits
          .filter((a) => a.action === "integration.connection.access_changed")
          .map((a) => a.spaceId),
      ).toEqual([null, null]);
      expect(audits.some((a) => a.action === "integration.connection.share_added")).toBe(false);
      expect(audits.every((a) => a.orgId === ctx.orgId)).toBe(true);
    });

    it("answers 404 to anyone but the owner, and changes nothing", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-other" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@mepatch/other",
        userId: ctx.user.id,
        label: "Mine",
      });
      const stranger = await createTestUser();

      expect((await patch(id, { Cookie: stranger.cookie }, { label: "Hijack" })).status).toBe(404);
      const [row] = await db
        .select({ label: integrationConnections.label })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, id));
      expect(row?.label).toBe("Mine");
    });

    it("refuses shared_space_ids on the PATCH: shares are a sub-resource (400)", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-field" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@mepatch/field",
        userId: ctx.user.id,
      });

      const res = await patch(id, { Cookie: ctx.cookie }, { shared_space_ids: [spaceB.id] });
      expect(res.status).toBe(400);
      expect(await sharesOf(id)).toEqual([]);
    });

    it("holds an API key to its binding and to its integrations:connect ceiling", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-key" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const outside = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: spaceB.id,
        integrationId: "@mepatch/outside",
        userId: ctx.user.id,
      });
      const inside = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: spaceB.id,
        integrationId: "@mepatch/inside",
        userId: ctx.user.id,
      });
      // An org-level row reaches a key confined to a space only where its integration runs.
      await seedSpacePackage(ctx.defaultSpaceId, "@mepatch/inside");
      const key = (scopes: string[]) =>
        seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes,
        });
      const connectKey = {
        Authorization: `Bearer ${(await key(["integrations:connect"])).rawKey}`,
      };
      const readKey = { Authorization: `Bearer ${(await key(["integrations:read"])).rawKey}` };

      const ofKeySpace = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@mepatch/key-space",
        userId: ctx.user.id,
      });

      // A space-scoped row of another space is outside the key's binding.
      expect((await patch(outside, connectKey, { label: "x" })).status).toBe(404);
      // An org-scoped row reaches the key's space, wherever it was connected from, but serves
      // other spaces too: the key shares it into its own space, and renames none but its own.
      expect((await patch(inside, connectKey, { label: "y" })).status).toBe(403);
      expect((await share("PUT", inside, connectKey, ctx.defaultSpaceId)).status).toBe(204);
      expect(await sharesOf(inside)).toEqual([ctx.defaultSpaceId]);
      expect((await patch(ofKeySpace, connectKey, { label: "y" })).status).toBe(200);
      expect((await patch(ofKeySpace, readKey, { label: "z" })).status).toBe(403);
    });

    it("holds a key bound to a space to that space's share", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-bound" });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: spaceB.id,
        integrationId: "@mepatch/bound",
        userId: ctx.user.id,
        sharedWithSpace: true,
      });
      // An org-level row reaches a key confined to a space only where its integration runs.
      await seedSpacePackage(ctx.defaultSpaceId, "@mepatch/bound");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:connect"],
      });
      const bearer = { Authorization: `Bearer ${key.rawKey}` };

      // The key shares into its own space only: B's share is neither read nor touched.
      expect((await share("PUT", id, bearer, spaceB.id)).status).toBe(403);
      expect((await share("DELETE", id, bearer, spaceB.id)).status).toBe(403);
      expect(await sharesOf(id)).toEqual([spaceB.id]);
      expect((await share("PUT", id, bearer, ctx.defaultSpaceId)).status).toBe(204);
      expect(await sharesOf(id)).toEqual([spaceB.id, ctx.defaultSpaceId].toSorted());
      expect((await share("DELETE", id, bearer, ctx.defaultSpaceId)).status).toBe(204);
      expect(await sharesOf(id)).toEqual([spaceB.id]);
    });

    it("refuses a member sharing into a space that blocks user connections, not its governor", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-block" });
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id);
      const blocked = await seedSpace({ orgId: ctx.orgId, name: "Locked" });
      const integrationId = "@mepatch/blocked";
      const memberRow = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId,
        userId: member.id,
      });
      await seedSpacePackage(blocked.id, integrationId, { blockUserConnections: true });
      const [governorRow] = await db
        .insert(integrationConnections)
        .values({
          integrationId,
          authKey: "google",
          accountId: "acct-governor",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: "x",
          scopesGranted: [],
          label: "Shared",
        })
        .returning({ id: integrationConnections.id });
      const refused = await share("PUT", memberRow, { Cookie: member.cookie }, blocked.id);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe("connection_blocked_by_admin");
      // The org owner holds `admin` — and `integrations:configure` — in every team space.
      const allowed = await share("PUT", governorRow!.id, { Cookie: ctx.cookie }, blocked.id);
      expect(allowed.status).toBe(204);
    });

    it("refuses an owner sharing into a space where they cannot connect, on both doors", async () => {
      const ctx = await createTestContext({ orgSlug: "mepatch-connect" });
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id);
      const viewing = await seedSpace({ orgId: ctx.orgId, name: "Viewing" });
      await seedSpaceMember({ spaceId: viewing.id, userId: member.id, presetRole: "viewer" });
      const operating = await seedSpace({ orgId: ctx.orgId, name: "Operating" });
      const integrationId = "@mepatch/connect";
      const id = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId,
        userId: member.id,
      });
      const spaceDoor = (method: "PUT" | "DELETE", spaceId: string) =>
        app.request(`/api/integrations/${integrationId}/connections/${id}/shares/${spaceId}`, {
          method,
          headers: authHeaders({ ...ctx, cookie: member.cookie }),
        });

      const refused = await share("PUT", id, { Cookie: member.cookie }, viewing.id);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { detail: string }).detail).toContain(viewing.id);
      expect((await spaceDoor("PUT", viewing.id)).status).toBe(403);
      expect((await share("PUT", id, { Cookie: member.cookie }, operating.id)).status).toBe(204);
      expect((await spaceDoor("PUT", ctx.defaultSpaceId)).status).toBe(204);
      expect(await sharesOf(id)).toEqual([operating.id, ctx.defaultSpaceId].toSorted());
    });
  });

  describe("DELETE /api/me/connections/:connectionId", () => {
    it("returns 204 and deletes nothing for a nonexistent connection id (no disclosure)", async () => {
      const ctx = await createTestContext({ orgSlug: "del-org" });
      // Seed one real connection so we can prove the no-op delete left it intact.
      const survivorId = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@del/gmail",
        userId: ctx.user.id,
      });

      // A random UUID that has no matching row. The route returns 204 (not
      // 404) so a caller probing ids can't distinguish "never existed" from
      // "already deleted" — same end state, no information disclosure.
      const randomId = crypto.randomUUID();
      const res = await app.request(`/api/me/connections/${randomId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(res.status).toBe(204);

      // The unrelated survivor row is untouched.
      const rows = await db.select({ id: integrationConnections.id }).from(integrationConnections);
      expect(rows.map((r) => r.id)).toContain(survivorId);
      expect(rows).toHaveLength(1);
    });

    it("does not let actor B delete actor A's connection (ownership boundary)", async () => {
      // Actor A owns the connection in their own org/space.
      const ctxA = await createTestContext({ orgSlug: "victim-org" });
      const connId = await seedConnectionFor({
        orgId: ctxA.orgId,
        spaceId: ctxA.defaultSpaceId,
        integrationId: "@del/owned-by-a",
        userId: ctxA.user.id,
      });

      // Actor B is a completely separate user. /me/* skips org/space context,
      // so B can address the row by id — but the service's (userId | endUserId)
      // ownership filter must refuse to delete a row B doesn't own.
      const userB = await createTestUser();
      const res = await app.request(`/api/me/connections/${connId}`, {
        method: "DELETE",
        headers: { Cookie: userB.cookie },
      });
      // The route still returns 204 (it re-derives scope from the row and the
      // service no-ops on the ownership filter rather than 404-ing), but A's
      // row MUST survive — that's the security boundary under test.
      expect([204, 404]).toContain(res.status);

      const after = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connId));
      expect(after).toHaveLength(1);
    });

    it("lets the owner delete their own connection (204, row gone)", async () => {
      const ctx = await createTestContext({ orgSlug: "self-del-org" });
      const connId = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@del/mine",
        userId: ctx.user.id,
      });

      const res = await app.request(`/api/me/connections/${connId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(res.status).toBe(204);

      const after = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connId));
      expect(after).toHaveLength(0);
    });

    it("deletes an org-scoped connection, auditing it in its org", async () => {
      const ctx = await createTestContext({ orgSlug: "org-del-org" });
      const connId = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        integrationId: "@del/org-row",
        userId: ctx.user.id,
      });

      const res = await app.request(`/api/me/connections/${connId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(res.status).toBe(204);
      await assertDbMissing(integrationConnections, eq(integrationConnections.id, connId));
      const [event] = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, connId));
      expect(event?.orgId).toBe(ctx.orgId);
    });

    it("audits a cookie-session delete in the connection's org", async () => {
      const ctx = await createTestContext({ orgSlug: "self-del-audit" });
      const connId = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@del/audited",
        userId: ctx.user.id,
      });

      const res = await app.request(`/api/me/connections/${connId}`, {
        method: "DELETE",
        headers: { Cookie: ctx.cookie },
      });
      expect(res.status).toBe(204);

      const [event] = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, connId));
      expect(event?.action).toBe("integration.connection.deleted");
      expect(event?.orgId).toBe(ctx.orgId);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request(`/api/me/connections/${crypto.randomUUID()}`, {
        method: "DELETE",
      });
      expect(res.status).toBe(401);
    });
  });

  // ── CRIT-03 — /me/connections is (org, space)-scoped for an API key ──
  //
  // An API key authenticates as its CREATOR, but the key itself is bound to
  // one org + one space. `listMeConnections(actor, authority)` now takes
  // a required authority: `api_key` → `bound` with the key's own
  // orgId/spaceId. Pre-fix, the key inherited the creator's cross-org
  // `user_global` view — a leaked key could enumerate (and destructively
  // delete) the creator's connections in EVERY org they belong to.
  describe("/api/me/connections API-key authority scoping (CRIT-03)", () => {
    type Group = {
      source_id: string;
      connections: Array<{ connection_id: string; org: { id: string } }>;
    };

    async function setupTwoOrgConnections() {
      const user = await createTestUser();
      const { org: orgA, defaultSpaceId: spaceA } = await createTestOrg(user.id, {
        slug: "crit03-org-a",
      });
      const { org: orgB, defaultSpaceId: spaceB } = await createTestOrg(user.id, {
        slug: "crit03-org-b",
      });
      const connA = await seedConnectionFor({
        orgId: orgA.id,
        spaceId: spaceA,
        integrationId: "@crit03/conn-a",
        userId: user.id,
      });
      // The key below is bound to `spaceA`, and lists only what that space runs.
      await seedSpacePackage(spaceA, "@crit03/conn-a");
      const connB = await seedConnectionFor({
        orgId: orgB.id,
        spaceId: spaceB,
        integrationId: "@crit03/conn-b",
        userId: user.id,
      });
      // Key bound to org A's default space, created by the same user, holding
      // the scopes these routes are capped by: the binding is under test here.
      const apiKey = await seedApiKey({
        orgId: orgA.id,
        spaceId: spaceA,
        createdBy: user.id,
        scopes: ["integrations:read", "integrations:disconnect"],
      });
      return { user, orgA, orgB, spaceA, connA, connB, bearer: `Bearer ${apiKey.rawKey}` };
    }

    it("cookie session lists connections from BOTH orgs (cross-org dashboard intact)", async () => {
      const { user, connA, connB } = await setupTwoOrgConnections();

      const res = await app.request("/api/me/connections", {
        headers: { Cookie: user.cookie },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Group[] };
      const connectionIds = body.data.flatMap((g) => g.connections.map((c) => c.connection_id));
      expect(connectionIds).toContain(connA);
      expect(connectionIds).toContain(connB);
    });

    it("an API key bound to org A lists ONLY the org-A connection", async () => {
      const { orgA, connA, connB, bearer } = await setupTwoOrgConnections();

      const res = await app.request("/api/me/connections", {
        headers: { Authorization: bearer },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Group[] };
      const connectionIds = body.data.flatMap((g) => g.connections.map((c) => c.connection_id));
      expect(connectionIds).toContain(connA);
      // Pre-fix, the creator's cross-org view leaked the org-B connection here.
      expect(connectionIds).not.toContain(connB);
      for (const group of body.data) {
        for (const conn of group.connections) {
          expect(conn.org.id).toBe(orgA.id);
        }
      }
    });

    it("an API key pinned to a space lists the org-scoped connections reaching it", async () => {
      const { user, orgA, spaceA, bearer } = await setupTwoOrgConnections();
      const elsewhere = await seedSpace({ orgId: orgA.id, name: "Elsewhere" });
      const orgRow = await seedConnectionFor({
        orgId: orgA.id,
        spaceId: null,
        originSpaceId: elsewhere.id,
        integrationId: "@crit03/org-row",
        userId: user.id,
      });
      await seedSpacePackage(spaceA, "@crit03/org-row");
      const spaceRow = await seedConnectionFor({
        orgId: orgA.id,
        spaceId: elsewhere.id,
        integrationId: "@crit03/space-row",
        userId: user.id,
      });

      const res = await app.request("/api/me/connections", { headers: { Authorization: bearer } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Group[] };
      const connectionIds = body.data.flatMap((g) => g.connections.map((c) => c.connection_id));
      expect(connectionIds).toContain(orgRow);
      expect(connectionIds).not.toContain(spaceRow);
    });

    it("an org-A API key cannot delete the org-B connection (row survives)", async () => {
      const { connB, bearer } = await setupTwoOrgConnections();

      const res = await app.request(`/api/me/connections/${connB}`, {
        method: "DELETE",
        headers: { Authorization: bearer },
      });

      // 204 by design — non-disclosure: a probing key must not learn whether
      // the id exists outside its boundary. The security assertion is the DB
      // state, not the status code.
      expect(res.status).toBe(204);
      await assertDbHas(integrationConnections, eq(integrationConnections.id, connB));
    });

    it("a key pinned to a space cannot delete an org-scoped connection reaching it (403)", async () => {
      const { user, orgA, spaceA, bearer } = await setupTwoOrgConnections();
      const elsewhere = await seedSpace({ orgId: orgA.id, name: "Elsewhere" });
      const orgRow = await seedConnectionFor({
        orgId: orgA.id,
        spaceId: null,
        originSpaceId: elsewhere.id,
        integrationId: "@crit03/org-del",
        userId: user.id,
      });
      // An org-level row reaches a key confined to a space only where its integration runs.
      await seedSpacePackage(spaceA, "@crit03/org-del");

      const res = await app.request(`/api/me/connections/${orgRow}`, {
        method: "DELETE",
        headers: { Authorization: bearer },
      });

      expect(res.status).toBe(403);
      await assertDbHas(integrationConnections, eq(integrationConnections.id, orgRow));
    });

    it("an org-A API key CAN delete a connection inside its own (org, space)", async () => {
      const { connA, bearer } = await setupTwoOrgConnections();

      const res = await app.request(`/api/me/connections/${connA}`, {
        method: "DELETE",
        headers: { Authorization: bearer },
      });

      expect(res.status).toBe(204);
      const after = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connA));
      expect(after).toHaveLength(0);
    });
  });
  describe("/api/me/connections under the credential ceiling", () => {
    // Ownership authorizes these routes, so a role grant is never asked; a
    // delegated credential is still held to its own scopes (RBAC spec §7.1).
    async function setup(scopes: string[]) {
      const ctx = await createTestContext({ orgSlug: "ceiling-org" });
      const connectionId = await seedConnectionFor({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: "@ceiling/conn",
        userId: ctx.user.id,
      });
      // The key below is bound to the default space, and lists only what it runs.
      await seedSpacePackage(ctx.defaultSpaceId, "@ceiling/conn");
      const apiKey = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes,
      });
      return { ctx, connectionId, bearer: `Bearer ${apiKey.rawKey}` };
    }

    function deleteConnection(connectionId: string, headers: Record<string, string>) {
      return app.request(`/api/me/connections/${connectionId}`, { method: "DELETE", headers });
    }

    async function listedIds(headers: Record<string, string>): Promise<string[]> {
      const res = await app.request("/api/me/connections", { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ connections: Array<{ connection_id: string }> }>;
      };
      return body.data.flatMap((g) => g.connections.map((c) => c.connection_id));
    }

    async function connectionExists(connectionId: string): Promise<boolean> {
      const rows = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connectionId));
      return rows.length === 1;
    }

    it("DELETE: a key without integrations:disconnect is refused, the row kept", async () => {
      const { connectionId, bearer } = await setup(["integrations:read", "integrations:connect"]);
      const res = await deleteConnection(connectionId, { Authorization: bearer });
      expect(res.status).toBe(403);
      expect(await connectionExists(connectionId)).toBe(true);
    });

    it("DELETE: a key with integrations:disconnect deletes the row", async () => {
      const { connectionId, bearer } = await setup(["integrations:disconnect"]);
      const res = await deleteConnection(connectionId, { Authorization: bearer });
      expect(res.status).toBe(204);
      expect(await connectionExists(connectionId)).toBe(false);
    });

    it("DELETE: a cookie session, which carries no ceiling, deletes the row", async () => {
      const { ctx, connectionId } = await setup([]);
      const res = await deleteConnection(connectionId, { Cookie: ctx.cookie });
      expect(res.status).toBe(204);
      expect(await connectionExists(connectionId)).toBe(false);
    });

    it("GET: a key without integrations:read is refused", async () => {
      const { bearer } = await setup(["integrations:connect", "integrations:disconnect"]);
      const res = await app.request("/api/me/connections", { headers: { Authorization: bearer } });
      expect(res.status).toBe(403);
    });

    it("GET: a key with integrations:read lists the connection", async () => {
      const { connectionId, bearer } = await setup(["integrations:read"]);
      expect(await listedIds({ Authorization: bearer })).toEqual([connectionId]);
    });

    it("GET: a cookie session, which carries no ceiling, lists the connection", async () => {
      const { ctx, connectionId } = await setup([]);
      expect(await listedIds({ Cookie: ctx.cookie })).toEqual([connectionId]);
    });

    // The handoff decrypts the credential to derive removal steps, and serves
    // only the DELETE above, so it carries the DELETE's cap.
    async function handoffStatus(connectionId: string, headers: Record<string, string>) {
      const res = await app.request(`/api/me/connections/${connectionId}/handoff`, { headers });
      return res.status;
    }

    it("handoff: a key without integrations:disconnect is refused", async () => {
      const { connectionId, bearer } = await setup(["integrations:read", "integrations:connect"]);
      expect(await handoffStatus(connectionId, { Authorization: bearer })).toBe(403);
    });

    it("handoff: a key with integrations:disconnect is served", async () => {
      const { connectionId, bearer } = await setup(["integrations:disconnect"]);
      expect(await handoffStatus(connectionId, { Authorization: bearer })).toBe(200);
    });

    it("handoff: a cookie session, which carries no ceiling, is served", async () => {
      const { ctx, connectionId } = await setup([]);
      // Unlike the list and the DELETE, this route runs under org context.
      const headers = { Cookie: ctx.cookie, "X-Org-Id": ctx.orgId };
      expect(await handoffStatus(connectionId, headers)).toBe(200);
    });
  });
});
