// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: `/api/connection-requests` (governor) and its recipient doors
 * (`/received`, `/{id}/decline`).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  createTestUser,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedPackage, seedSpace } from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import {
  auditEvents,
  connectionRequestRecipients,
  connectionRequests,
  integrationConnections,
  integrationScopeSets,
  notifications,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();

const delivery = {
  http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
};

const CATALOG = [
  { value: "read", label: "Read" },
  { value: "write", label: "Write" },
  { value: "admin", label: "Admin" },
];

const PACKAGE = "@myorg/gmail";

function manifestOf(name: string): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "0.1.0",
    display_name: "Gmail",
    description: "Gmail integration",
    source: {
      kind: "local",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: { command: "node", args: ["server/index.js"] },
      },
    },
    auths: {
      google: {
        type: "oauth2",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        required_scopes: ["read"],
        scope_catalog: CATALOG,
        authorized_uris: ["https://www.googleapis.com/**"],
        delivery,
      },
    },
  } as unknown as IntegrationManifest;
}

interface RequestBody {
  id: string;
  integration_package_id: string;
  auth_key: string;
  scope_set: { id: string; name: string };
  message: string | null;
  created_by_name: string | null;
  recipients: {
    user_id: string;
    name: string;
    email: string;
    status: string;
    declined_at: string | null;
  }[];
}

describe("connection requests", () => {
  let ctx: TestContext;
  let json: Record<string, string>;
  let operator: TestContext;
  let setId: string;

  async function seedSet(
    scopes: string[],
    opts: { packageId?: string; orgId?: string; name?: string } = {},
  ) {
    const [row] = await db
      .insert(integrationScopeSets)
      .values({
        orgId: opts.orgId ?? ctx.orgId,
        packageId: opts.packageId ?? PACKAGE,
        authKey: "google",
        name: opts.name ?? `set-${crypto.randomUUID().slice(0, 6)}`,
        scopes,
      })
      .returning({ id: integrationScopeSets.id });
    return row!.id;
  }

  async function seedConnection(
    owner: TestContext,
    scopesGranted: string[],
    opts: { needsReconnection?: boolean; shared?: boolean } = {},
  ) {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: PACKAGE,
        authKey: "google",
        accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: owner.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { x: "secret" } }),
        scopesGranted,
        needsReconnection: opts.needsReconnection ?? false,
        label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      })
      .returning({ id: integrationConnections.id });
    if (opts.shared) await seedShares(row!.id, [ctx.defaultSpaceId]);
    return row!.id;
  }

  const create = async (
    body: Record<string, unknown>,
    headers: Record<string, string> = json,
  ): Promise<Response> =>
    app.request("/api/connection-requests", {
      method: "POST",
      headers,
      body: JSON.stringify({
        integration_package_id: PACKAGE,
        auth_key: "google",
        scope_set_id: setId,
        recipient_user_ids: [operator.user.id],
        ...body,
      }),
    });

  const list = async (headers: Record<string, string> = authHeaders(ctx)) => {
    const res = await app.request("/api/connection-requests", { headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: RequestBody[] }).data;
  };

  const statusOf = async (userId: string, headers?: Record<string, string>) =>
    (await list(headers))[0]!.recipients.find((r) => r.user_id === userId)!.status;

  const notices = () =>
    db.select().from(notifications).where(eq(notifications.type, "connection_requested"));

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    json = authHeaders(ctx, { "Content-Type": "application/json" });
    operator = await memberContext(ctx, "member", "operator");
    await seedPackage({
      id: PACKAGE,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifestOf(PACKAGE),
    });
    setId = await seedSet(["write"], { name: "Écriture" });
  });

  it("creates a request, lists it pending, notifies each recipient once and audits", async () => {
    const other = await memberContext(ctx, "member", "operator");
    const res = await create({
      message: "  Merci  ",
      recipient_user_ids: [operator.user.id, other.user.id],
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as RequestBody;
    expect(created).toMatchObject({
      integration_package_id: PACKAGE,
      auth_key: "google",
      scope_set: { id: setId, name: "Écriture" },
      message: "Merci",
      created_by_name: ctx.user.name,
    });
    expect(created.recipients.map((r) => r.status)).toEqual(["pending", "pending"]);

    const [listed] = await list();
    expect(listed?.id).toBe(created.id);
    expect(listed?.recipients.map((r) => r.user_id).sort()).toEqual(
      [operator.user.id, other.user.id].sort(),
    );
    expect(listed?.recipients[0]).toMatchObject({ declined_at: null });

    const rows = await notices();
    expect(rows.map((n) => n.recipientId).sort()).toEqual([operator.user.id, other.user.id].sort());
    expect(rows[0]).toMatchObject({ spaceId: ctx.defaultSpaceId, readAt: null });
    expect(rows[0]!.payload).toEqual({
      packageId: PACKAGE,
      integration_name: "Gmail",
      request_id: created.id,
      auth_key: "google",
      scope_set_id: setId,
      scope_set_name: "Écriture",
      requested_by_name: ctx.user.name,
    });

    const audit = (await db.select().from(auditEvents)).find(
      (e) => e.action === "connection_request.created",
    );
    expect(audit).toMatchObject({ resourceType: "connection_request", resourceId: created.id });
  });

  it("filters the list by integration", async () => {
    await create({});
    const filtered = await app.request(
      `/api/connection-requests?integration_package_id=${encodeURIComponent("@myorg/other")}`,
      { headers: authHeaders(ctx) },
    );
    expect(((await filtered.json()) as { data: unknown[] }).data).toEqual([]);
    const bad = await app.request("/api/connection-requests?integration_package_id=nope", {
      headers: authHeaders(ctx),
    });
    expect(bad.status).toBe(400);
  });

  it("refuses a recipient who cannot connect, is unknown or is repeated (400 on recipient_user_ids)", async () => {
    const viewer = await memberContext(ctx, "member", "viewer");
    const stranger = await createTestUser();
    for (const ids of [[viewer.user.id], [stranger.id], [operator.user.id, "usr_unknown"]]) {
      const res = await create({ recipient_user_ids: ids });
      await expectRejectedField(res, "recipient_user_ids");
    }
    const repeated = await create({ recipient_user_ids: [operator.user.id, operator.user.id] });
    await expectRejectedField(repeated, "recipient_user_ids");
    const empty = await create({ recipient_user_ids: [] });
    await expectRejectedField(empty, "recipient_user_ids");
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
    expect(await notices()).toHaveLength(0);
  });

  it("refuses a scope set of another integration, auth or organization (404)", async () => {
    await seedPackage({
      id: "@myorg/other",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifestOf("@myorg/other"),
    });
    const otherIntegration = await seedSet(["read"], { packageId: "@myorg/other" });
    const foreign = await createTestContext({ orgSlug: "foreignorg" });
    await seedPackage({
      id: "@foreignorg/gmail",
      orgId: foreign.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifestOf("@foreignorg/gmail"),
    });
    const foreignSet = await seedSet(["read"], {
      orgId: foreign.orgId,
      packageId: "@foreignorg/gmail",
    });
    expect((await create({ scope_set_id: otherIntegration })).status).toBe(404);
    expect((await create({ scope_set_id: foreignSet })).status).toBe(404);
    expect((await create({ scope_set_id: crypto.randomUUID() })).status).toBe(404);
    expect((await create({ auth_key: "unknown" })).status).toBe(404);
    expect((await create({ integration_package_id: "@myorg/missing" })).status).toBe(404);
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
  });

  it("derives fulfilled from the recipient's own connections, and pending again when the set grows", async () => {
    const otherUser = await memberContext(ctx, "member", "operator");
    await create({ recipient_user_ids: [operator.user.id, otherUser.user.id] });
    expect(await statusOf(operator.user.id)).toBe("pending");

    // Covers `read` (required) but not `write` (the set).
    const connection = await seedConnection(operator, ["read"]);
    expect(await statusOf(operator.user.id)).toBe("pending");

    await db
      .update(integrationConnections)
      .set({ scopesGranted: ["read", "write"] })
      .where(eq(integrationConnections.id, connection));
    expect(await statusOf(operator.user.id)).toBe("fulfilled");
    expect(await statusOf(otherUser.user.id)).toBe("pending");

    await db
      .update(integrationConnections)
      .set({ needsReconnection: true })
      .where(eq(integrationConnections.id, connection));
    expect(await statusOf(operator.user.id)).toBe("pending");
    await db
      .update(integrationConnections)
      .set({ needsReconnection: false })
      .where(eq(integrationConnections.id, connection));
    expect(await statusOf(operator.user.id)).toBe("fulfilled");

    await db
      .update(integrationScopeSets)
      .set({ scopes: ["write", "admin"] })
      .where(eq(integrationScopeSets.id, setId));
    expect(await statusOf(operator.user.id)).toBe("pending");
  });

  it("does not count a colleague's shared connection, nor one in another space", async () => {
    await create({});
    const colleague = await memberContext(ctx, "member", "operator");
    await seedConnection(colleague, ["read", "write"], { shared: true });
    expect(await statusOf(operator.user.id)).toBe("pending");

    const [other] = await db
      .insert(integrationConnections)
      .values({
        integrationId: PACKAGE,
        authKey: "google",
        accountId: "acct-elsewhere",
        orgId: ctx.orgId,
        spaceId: (await seedSpace({ orgId: ctx.orgId, name: "Bravo" })).id,
        userId: operator.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { x: "secret" } }),
        scopesGranted: ["read", "write"],
        label: "Ailleurs",
      })
      .returning({ id: integrationConnections.id });
    expect(other).toBeDefined();
    expect(await statusOf(operator.user.id)).toBe("pending");
  });

  it("notifies no recipient who already covers the request", async () => {
    const covered = await memberContext(ctx, "member", "operator");
    await seedConnection(covered, ["read", "write"]);
    const res = await create({ recipient_user_ids: [covered.user.id, operator.user.id] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RequestBody;
    expect(body.recipients.find((r) => r.user_id === covered.user.id)?.status).toBe("fulfilled");
    expect((await notices()).map((n) => n.recipientId)).toEqual([operator.user.id]);
  });

  it("serves `received` with the caller's pending requests alone", async () => {
    const other = await memberContext(ctx, "member", "operator");
    await create({ recipient_user_ids: [operator.user.id, other.user.id] });
    const res = await app.request("/api/connection-requests/received", {
      headers: authHeaders(operator),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: RequestBody[] };
    expect(data).toHaveLength(1);
    expect(data[0]!.recipients.map((r) => r.user_id)).toEqual([operator.user.id]);

    await seedConnection(operator, ["read", "write"]);
    const fulfilled = await app.request("/api/connection-requests/received", {
      headers: authHeaders(operator),
    });
    expect(((await fulfilled.json()) as { data: unknown[] }).data).toEqual([]);

    const stranger = await memberContext(ctx, "member", "operator");
    const none = await app.request("/api/connection-requests/received", {
      headers: authHeaders(stranger),
    });
    expect(((await none.json()) as { data: unknown[] }).data).toEqual([]);
  });

  it("declines: marks the caller declined, reads their notice, 404s a non-recipient", async () => {
    const other = await memberContext(ctx, "member", "operator");
    const created = (await (
      await create({ recipient_user_ids: [operator.user.id, other.user.id] })
    ).json()) as RequestBody;

    const outsider = await memberContext(ctx, "member", "operator");
    const refused = await app.request(`/api/connection-requests/${created.id}/decline`, {
      method: "POST",
      headers: authHeaders(outsider),
    });
    expect(refused.status).toBe(404);
    expect((await notices()).every((n) => n.readAt === null)).toBe(true);

    const res = await app.request(`/api/connection-requests/${created.id}/decline`, {
      method: "POST",
      headers: authHeaders(operator),
    });
    expect(res.status).toBe(204);
    const [mine] = await list();
    const statuses = Object.fromEntries(mine!.recipients.map((r) => [r.user_id, r.status]));
    expect(statuses).toEqual({ [operator.user.id]: "declined", [other.user.id]: "pending" });
    expect(
      mine!.recipients.find((r) => r.user_id === operator.user.id)?.declined_at,
    ).not.toBeNull();

    const rows = await notices();
    expect(rows.find((n) => n.recipientId === operator.user.id)?.readAt).not.toBeNull();
    expect(rows.find((n) => n.recipientId === other.user.id)?.readAt).toBeNull();

    const received = await app.request("/api/connection-requests/received", {
      headers: authHeaders(operator),
    });
    expect(((await received.json()) as { data: unknown[] }).data).toEqual([]);
    expect(
      (await db.select().from(auditEvents)).some((e) => e.action === "connection_request.declined"),
    ).toBe(true);

    const unknown = await app.request(`/api/connection-requests/${crypto.randomUUID()}/decline`, {
      method: "POST",
      headers: authHeaders(operator),
    });
    expect(unknown.status).toBe(404);
  });

  it("cancels: deletes the request, its recipients and its notices", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    expect(await notices()).toHaveLength(1);

    const res = await app.request(`/api/connection-requests/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(204);
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
    expect(await db.select().from(connectionRequestRecipients)).toHaveLength(0);
    expect(await notices()).toHaveLength(0);
    expect(
      (await db.select().from(auditEvents)).some(
        (e) => e.action === "connection_request.cancelled",
      ),
    ).toBe(true);

    const again = await app.request(`/api/connection-requests/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(again.status).toBe(404);
  });

  it("deletes the request with its scope set", async () => {
    await create({});
    await db.delete(integrationScopeSets).where(eq(integrationScopeSets.id, setId));
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
  });

  it("holds the governor routes behind connection-requests:read and :write", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const asOperator = authHeaders(operator, { "Content-Type": "application/json" });
    const denied = [
      await app.request("/api/connection-requests", { headers: asOperator }),
      await create({}, asOperator),
      await app.request(`/api/connection-requests/${created.id}`, {
        method: "DELETE",
        headers: asOperator,
      }),
    ];
    expect(denied.map((r) => r.status)).toEqual([403, 403, 403]);
    expect(await db.select().from(connectionRequests)).toHaveLength(1);

    const builder = await memberContext(ctx, "member", "builder");
    const read = await app.request("/api/connection-requests", { headers: authHeaders(builder) });
    expect(read.status).toBe(200);
  });

  it("keeps a request inside its space", async () => {
    await create({});
    const bravo = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
    const headers = { ...authHeaders(ctx), "X-Space-Id": bravo.id };
    expect(await list(headers)).toEqual([]);
    const [row] = await db.select({ id: connectionRequests.id }).from(connectionRequests);
    const id = row!.id;
    const cancel = await app.request(`/api/connection-requests/${id}`, {
      method: "DELETE",
      headers,
    });
    expect(cancel.status).toBe(404);
    const decline = await app.request(`/api/connection-requests/${id}/decline`, {
      method: "POST",
      headers: { ...authHeaders(operator), "X-Space-Id": bravo.id },
    });
    expect([403, 404]).toContain(decline.status);
    expect(
      await db
        .select()
        .from(connectionRequestRecipients)
        .where(and(eq(connectionRequestRecipients.requestId, id))),
    ).toHaveLength(1);
  });
});
