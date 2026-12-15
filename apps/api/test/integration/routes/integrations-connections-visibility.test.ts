// SPDX-License-Identifier: Apache-2.0

/**
 * Connection *visibility* at the HTTP boundary — who sees which
 * `integration_connections` rows on the integration settings surface.
 *
 *   GET /api/integrations/:packageId/connections
 *   GET /api/integrations/:packageId            (`auths[].connections`, `ready`)
 *
 * Both read `listIntegrationConnections`, whose predicate is the actor's own
 * rows that reach the space UNION every row shared into it — the same set the
 * runtime resolver picks from. Before that union the list was own-only, which
 * made the admin org-default and pin pickers unable to offer another member's
 * shared connection even though the pin endpoint accepts one, and made
 * `auths[].ready` report "not connected" for an actor whose run would in fact
 * resolve a shared connection. Sharing is per target space, and a non-owner
 * reads it projected onto the current space only.
 *
 * Ownership-scoped *writes* keep their own tests: metadata PATCH authz lives in
 * `integrations-authz.test.ts`, delete in `me.test.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  createTestUser,
  authHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedApiKey, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  integrationConnections,
  spaceIntegrationDefaults,
  integrationPins,
  organizationMembers,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const INTEGRATION = "@visorg/svc";

interface ConnectionDTO {
  id: string;
  account_id: string;
  owner_id: string;
  owner_name?: string | null;
  locked_by?: "admin_pin" | "org_default" | null;
  locked_by_level?: "space" | "organization" | null;
  identity_claims: Record<string, unknown> | null;
  requested_scopes?: string[];
  scope: "org" | "space";
  shared_here: boolean;
  /** Owner's own session only. */
  shared_space_ids?: string[];
  /** Owner's own session only. */
  origin_space_id?: string | null;
  needs_reconnection: boolean;
  needs_reconnection_cause: string | null;
  needs_reconnection_at: string | null;
}

describe("GET /api/integrations/:packageId/connections — own ∪ shared into the space", () => {
  let ctx: TestContext;
  /** A second dashboard user, plain `member` of the same org. */
  let other: Awaited<ReturnType<typeof createTestUser>>;

  function otherHeaders(): Record<string, string> {
    return {
      Cookie: other.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
    };
  }

  /** Space-scoped in the default space unless `originSpaceId` makes it org-scoped. */
  async function seedConnection(opts: {
    userId: string;
    accountId: string;
    shared: boolean;
    needsReconnection?: boolean;
    needsReconnectionCause?: "refresh_token_revoked";
    needsReconnectionAt?: Date;
    originSpaceId?: string;
    sharedSpaceIds?: string[];
    createdAt?: Date;
  }): Promise<string> {
    const orgScoped = opts.originSpaceId !== undefined;
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: "primary",
        accountId: opts.accountId,
        label: opts.accountId,
        orgId: ctx.orgId,
        spaceId: orgScoped ? null : ctx.defaultSpaceId,
        originSpaceId: opts.originSpaceId ?? null,
        userId: opts.userId,
        endUserId: null,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "secret" } }),
        scopesGranted: [],
        requestedScopes: ["mail.send"],
        identityClaims: { email: `${opts.accountId}@example.com`, sub: `sub-${opts.accountId}` },
        needsReconnection: opts.needsReconnection ?? false,
        needsReconnectionCause: opts.needsReconnectionCause ?? null,
        needsReconnectionAt: opts.needsReconnectionAt ?? null,
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      })
      .returning({ id: integrationConnections.id });
    await seedShares(row!.id, opts.sharedSpaceIds ?? (opts.shared ? [ctx.defaultSpaceId] : []));
    return row!.id;
  }

  async function listAs(headers: Record<string, string>): Promise<ConnectionDTO[]> {
    const res = await app.request(`/api/integrations/${INTEGRATION}/connections`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: ConnectionDTO[] };
    return body.data;
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "visorg" });

    other = await createTestUser({ name: "Mike Shared" });
    await db.insert(organizationMembers).values({
      orgId: ctx.orgId,
      userId: other.id,
      role: "member",
    });

    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localIntegrationManifest({
        name: INTEGRATION,
        version: "1.0.0",
        auths: {
          primary: {
            type: "api_key",
            authorizedUris: ["https://api.example.com/**"],
            credentialFields: ["api_key"],
            delivery: httpHeaderDelivery({
              name: "Authorization",
              prefix: "Bearer ",
              field: "api_key",
            }),
          },
        },
        tools_policy: { search: {} },
      }),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  });

  it("returns another member's SHARED connection", async () => {
    const sharedId = await seedConnection({
      userId: other.id,
      accountId: "mike-shared",
      shared: true,
    });

    const ids = (await listAs(authHeaders(ctx))).map((c) => c.id);
    expect(ids).toContain(sharedId);
  });

  it("never returns another member's PRIVATE connection", async () => {
    const privateId = await seedConnection({
      userId: other.id,
      accountId: "mike-private",
      shared: false,
    });
    const ownId = await seedConnection({
      userId: ctx.user.id,
      accountId: "mine",
      shared: false,
    });

    const ids = (await listAs(authHeaders(ctx))).map((c) => c.id);
    expect(ids).toContain(ownId);
    expect(ids).not.toContain(privateId);
  });

  it("serves the recorded death cause and its date, or null/null for a live row", async () => {
    const at = new Date("2026-03-01T10:00:00.000Z");
    const flaggedId = await seedConnection({
      userId: ctx.user.id,
      accountId: "flagged",
      shared: false,
      needsReconnection: true,
      needsReconnectionCause: "refresh_token_revoked",
      needsReconnectionAt: at,
    });
    const liveId = await seedConnection({ userId: ctx.user.id, accountId: "live", shared: false });

    const rows = await listAs(authHeaders(ctx));
    expect(rows.find((c) => c.id === flaggedId)).toMatchObject({
      needs_reconnection: true,
      needs_reconnection_cause: "refresh_token_revoked",
      needs_reconnection_at: "2026-03-01T10:00:00.000Z",
    });
    expect(rows.find((c) => c.id === liveId)).toMatchObject({
      needs_reconnection: false,
      needs_reconnection_cause: null,
      needs_reconnection_at: null,
    });
  });

  it("labels a shared row with its owner's display name", async () => {
    const sharedId = await seedConnection({
      userId: other.id,
      accountId: "mike-shared",
      shared: true,
    });

    const row = (await listAs(authHeaders(ctx))).find((c) => c.id === sharedId)!;
    expect(row.owner_id).toBe(other.id);
    expect(row.owner_name).toBe("Mike Shared");
  });

  it("reports which admin pin or org default locks each row", async () => {
    const pinned = await seedConnection({ userId: other.id, accountId: "pinned", shared: true });
    const defaulted = await seedConnection({ userId: other.id, accountId: "dflt", shared: true });
    const free = await seedConnection({ userId: ctx.user.id, accountId: "free", shared: true });
    const agent = await seedPackage({ id: "@visorg/agent", orgId: ctx.orgId });
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: agent.id,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: [pinned],
    });
    // Named by both: the pin takes precedence.
    await db.insert(spaceIntegrationDefaults).values({
      spaceId: ctx.defaultSpaceId,
      integrationId: INTEGRATION,
      connectionIds: [pinned, defaulted],
    });

    const lockOf = new Map(
      (await listAs(authHeaders(ctx))).map((c) => [c.id, [c.locked_by, c.locked_by_level]]),
    );
    expect(lockOf.get(pinned)).toEqual(["admin_pin", "space"]);
    expect(lockOf.get(defaulted)).toEqual(["org_default", "space"]);
    expect(lockOf.get(free)).toEqual([null, null]);
  });

  it("redacts identity_claims on rows the caller does not own, keeps them on their own", async () => {
    const sharedId = await seedConnection({
      userId: other.id,
      accountId: "mike-shared",
      shared: true,
    });
    const ownId = await seedConnection({
      userId: ctx.user.id,
      accountId: "mine",
      shared: false,
    });

    const rows = await listAs(authHeaders(ctx));
    // Sharing consents to *using* the credential, not to publishing the
    // owner's OIDC claim bag (email, sub) to every member of the org.
    expect(rows.find((c) => c.id === sharedId)!.identity_claims).toBeNull();
    expect(rows.find((c) => c.id === ownId)!.identity_claims).toEqual({
      email: "mine@example.com",
      sub: "sub-mine",
    });
    // `account_id` stays: the picker DTO already exposes it, and a connection
    // you are allowed to pick has to be identifiable.
    expect(rows.find((c) => c.id === sharedId)!.account_id).toBe("mike-shared");
    // The step-up demand is the owner's too: shown on their own row, absent from the colleague's.
    expect(rows.find((c) => c.id === ownId)!.requested_scopes).toEqual(["mail.send"]);
    expect(rows.find((c) => c.id === sharedId)).not.toHaveProperty("requested_scopes");
  });

  it("is symmetric — the sharing member still sees only their own rows plus shares", async () => {
    const adminPrivate = await seedConnection({
      userId: ctx.user.id,
      accountId: "admin-private",
      shared: false,
    });
    const mikeOwn = await seedConnection({
      userId: other.id,
      accountId: "mike-shared",
      shared: true,
    });

    const ids = (await listAs(otherHeaders())).map((c) => c.id);
    expect(ids).toContain(mikeOwn);
    // Being an org admin does not widen the *read* — only sharing does.
    expect(ids).not.toContain(adminPrivate);
  });

  it("keeps identity_claims redacted on the admin's rename echo of a shared connection", async () => {
    const sharedId = await seedConnection({
      userId: other.id,
      accountId: "mike-shared",
      shared: true,
    });

    // An org admin may rename a connection they do not own (owner OR admin on
    // the label branch). The 200 echo must not hand back what the list
    // withheld — otherwise the redaction is one PATCH away from bypassed.
    const res = await app.request(`/api/integrations/${INTEGRATION}/connections/${sharedId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Renamed by admin" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConnectionDTO & { label?: string | null };
    expect(body.label).toBe("Renamed by admin");
    expect(body.identity_claims).toBeNull();
  });

  it("lists oldest first, and a rename does not move the row", async () => {
    // PGlite's clock can stamp both rows alike; the id would then order them, not the age.
    const older = await seedConnection({
      userId: ctx.user.id,
      accountId: "older",
      shared: false,
      createdAt: new Date(Date.now() - 60_000),
    });
    const newer = await seedConnection({ userId: ctx.user.id, accountId: "newer", shared: true });

    const res = await app.request(`/api/integrations/${INTEGRATION}/connections/${older}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Renamed" }),
    });
    expect(res.status).toBe(200);

    expect((await listAs(authHeaders(ctx))).map((c) => c.id)).toEqual([older, newer]);
  });

  it("still returns identity_claims when the caller renames their OWN connection", async () => {
    const ownId = await seedConnection({
      userId: ctx.user.id,
      accountId: "mine",
      shared: false,
    });

    const res = await app.request(`/api/integrations/${INTEGRATION}/connections/${ownId}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ label: "My renamed connection" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConnectionDTO;
    expect(body.identity_claims).toEqual({ email: "mine@example.com", sub: "sub-mine" });
  });

  it("reports auths[].ready for an actor who owns nothing but inherits a share", async () => {
    await seedConnection({ userId: other.id, accountId: "mike-shared", shared: true });

    const res = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      auths: Array<{ auth_key: string; ready: boolean; connections: ConnectionDTO[] }>;
    };
    const primary = body.auths.find((a) => a.auth_key === "primary")!;
    // The caller owns no connection at all, yet a run resolves the shared one —
    // `ready` tracks that, so the chat connect card stops asking them to
    // connect something the platform already has.
    expect(primary.ready).toBe(true);
    expect(primary.connections).toHaveLength(1);
  });

  it("does not report ready when the only shared connection needs reconnection", async () => {
    await seedConnection({
      userId: other.id,
      accountId: "mike-stale",
      shared: true,
      needsReconnection: true,
    });

    const res = await app.request(`/api/integrations/${INTEGRATION}`, {
      headers: authHeaders(ctx),
    });
    const body = (await res.json()) as { auths: Array<{ auth_key: string; ready: boolean }> };
    expect(body.auths.find((a) => a.auth_key === "primary")!.ready).toBe(false);
  });
  it("lists the owner's org-scoped connection in every space of the org", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const orgRow = await seedConnection({
      userId: ctx.user.id,
      accountId: "org-row",
      shared: false,
      originSpaceId: ctx.defaultSpaceId,
    });

    const rows = await listAs({ ...authHeaders(ctx), "X-Space-Id": elsewhere.id });
    expect(rows.find((c) => c.id === orgRow)).toMatchObject({
      scope: "org",
      origin_space_id: ctx.defaultSpaceId,
      shared_space_ids: [],
    });
  });

  it("shows the owner the whole share set and a non-owner only the current space", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const orgRow = await seedConnection({
      userId: other.id,
      accountId: "mike-org",
      shared: true,
      originSpaceId: elsewhere.id,
      sharedSpaceIds: [elsewhere.id, ctx.defaultSpaceId],
    });

    const asOwner = (await listAs(otherHeaders())).find((c) => c.id === orgRow)!;
    expect(asOwner.shared_space_ids!.toSorted()).toEqual(
      [elsewhere.id, ctx.defaultSpaceId].toSorted(),
    );
    expect(asOwner.origin_space_id).toBe(elsewhere.id);

    const asOther = (await listAs(authHeaders(ctx))).find((c) => c.id === orgRow)!;
    expect(asOther).not.toHaveProperty("shared_space_ids");
    expect(asOther).not.toHaveProperty("origin_space_id");
    expect(asOther.shared_here).toBe(true);
  });

  it("projects the owner's own row to this space for a delegated credential", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const mine = await seedConnection({
      userId: ctx.user.id,
      accountId: "mine-org",
      shared: true,
      originSpaceId: elsewhere.id,
      sharedSpaceIds: [elsewhere.id, ctx.defaultSpaceId],
    });
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read"],
    });

    const viaKey = (await listAs({ Authorization: `Bearer ${key.rawKey}` })).find(
      (c) => c.id === mine,
    )!;
    // A delegated credential sees the row projected onto its space: its shares there, no origin.
    expect(viaKey).toMatchObject({
      shared_here: true,
      shared_space_ids: [ctx.defaultSpaceId],
      origin_space_id: null,
    });
    expect(viaKey.identity_claims).not.toBeNull();
    const viaSession = (await listAs(authHeaders(ctx))).find((c) => c.id === mine)!;
    expect(viaSession.origin_space_id).toBe(elsewhere.id);
  });

  it("locks the caller's own row by any space, another's by this space only", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const mine = await seedConnection({
      userId: ctx.user.id,
      accountId: "mine",
      shared: false,
      originSpaceId: ctx.defaultSpaceId,
    });
    const theirs = await seedConnection({
      userId: other.id,
      accountId: "theirs",
      shared: true,
      originSpaceId: ctx.defaultSpaceId,
      sharedSpaceIds: [ctx.defaultSpaceId, elsewhere.id],
    });
    const agent = await seedPackage({ id: "@visorg/agent", orgId: ctx.orgId });
    await db.insert(integrationPins).values({
      spaceId: elsewhere.id,
      packageId: agent.id,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: [mine, theirs],
    });

    const lockOf = new Map((await listAs(authHeaders(ctx))).map((c) => [c.id, c.locked_by]));
    expect(lockOf.get(mine)).toBe("admin_pin");
    expect(lockOf.get(theirs)).toBeNull();
  });

  it("does not list a member's org-scoped connection shared into another space only", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const orgRow = await seedConnection({
      userId: other.id,
      accountId: "mike-elsewhere",
      shared: true,
      originSpaceId: ctx.defaultSpaceId,
      sharedSpaceIds: [elsewhere.id],
    });

    expect((await listAs(authHeaders(ctx))).map((c) => c.id)).not.toContain(orgRow);
  });
});
