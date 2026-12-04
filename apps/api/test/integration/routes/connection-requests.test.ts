// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: `/api/connection-requests` (governor) and its recipient doors
 * (`/received`, `/{id}/decline`).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { isEmbeddedDb } from "@appstrate/db/client";
import { truncateAll, db } from "../../helpers/db.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import {
  authHeaders,
  createTestContext,
  createTestUser,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedEndUser,
  seedPackage,
  seedSpace,
  seedSpaceMember,
} from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import {
  auditEvents,
  connectionRequestRecipients,
  connectionRequests,
  integrationConnections,
  integrationScopeSets,
  notifications,
  spaceMembers,
} from "@appstrate/db/schema";
import {
  GMAIL_SCOPE_CATALOG,
  googleOAuthAuth,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { persistCredentialBundle } from "../../../src/services/integration-connections.ts";
import {
  renotifyScopeSetRequests,
  settleFulfilledRequestNotices,
} from "../../../src/services/connection-requests.ts";

const app = getTestApp();

const PACKAGE = "@myorg/gmail";

const manifestOf = (name: string) =>
  localIntegrationManifest({
    name,
    displayName: "Gmail",
    description: "Gmail integration",
    auths: {
      google: googleOAuthAuth(GMAIL_SCOPE_CATALOG),
      other: {
        ...googleOAuthAuth(GMAIL_SCOPE_CATALOG),
        authorizationEndpoint: "https://accounts.example.com/authorize",
        tokenEndpoint: "https://accounts.example.com/token",
        authorizedUris: ["https://api.example.com/**"],
      },
    },
  });

interface RequestBody {
  id: string;
  integration_package_id: string;
  auth_key: string;
  scope_set: { id: string; name: string };
  message: string | null;
  created_by_name: string | null;
  recipients: {
    userId: string;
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
    opts: { packageId?: string; orgId?: string; name?: string; authKey?: string } = {},
  ) {
    const [row] = await db
      .insert(integrationScopeSets)
      .values({
        orgId: opts.orgId ?? ctx.orgId,
        packageId: opts.packageId ?? PACKAGE,
        authKey: opts.authKey ?? "google",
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

  const list = async (headers: Record<string, string> = authHeaders(ctx), query = "") => {
    const res = await app.request(`/api/connection-requests${query}`, { headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: RequestBody[]; hasMore: boolean }).data;
  };

  // Connections seeded straight into the table settle as the connect paths do.
  const settle = (owner: TestContext) =>
    settleFulfilledRequestNotices({
      orgId: ctx.orgId,
      userId: owner.user.id,
      packageId: PACKAGE,
      authKey: "google",
    });

  const statusOf = async (userId: string, headers?: Record<string, string>) =>
    (await list(headers))[0]!.recipients.find((r) => r.userId === userId)!.status;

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
    expect(listed?.recipients.map((r) => r.userId).sort()).toEqual(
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
      (e) => e.action === "integration.connection_request.created",
    );
    expect(audit).toMatchObject({ resourceType: "connection_request", resourceId: created.id });
  });

  it("filters the list by integration", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const matching = await list(authHeaders(ctx), `?packageId=${encodeURIComponent(PACKAGE)}`);
    expect(matching.map((r) => r.id)).toEqual([created.id]);
    const filtered = await app.request(
      `/api/connection-requests?packageId=${encodeURIComponent("@myorg/other")}`,
      { headers: authHeaders(ctx) },
    );
    expect(((await filtered.json()) as { data: unknown[] }).data).toEqual([]);
    const bad = await app.request("/api/connection-requests?packageId=nope", {
      headers: authHeaders(ctx),
    });
    expect(bad.status).toBe(400);
  });

  it("refuses a body naming a recipient who cannot connect, is unknown or repeated, too many recipients or a long message (400)", async () => {
    const viewer = await memberContext(ctx, "member", "viewer");
    const stranger = await createTestUser();
    const refusals: [string, Record<string, unknown>][] = [
      ["recipient_user_ids", { recipient_user_ids: [viewer.user.id] }],
      ["recipient_user_ids", { recipient_user_ids: [stranger.id] }],
      ["recipient_user_ids", { recipient_user_ids: [operator.user.id, "usr_unknown"] }],
      ["recipient_user_ids", { recipient_user_ids: [operator.user.id, operator.user.id] }],
      ["recipient_user_ids", { recipient_user_ids: [] }],
      [
        "recipient_user_ids",
        { recipient_user_ids: Array.from({ length: 51 }, (_, i) => `usr_${i}`) },
      ],
      ["message", { message: "x".repeat(501) }],
    ];
    for (const [field, body] of refusals) await expectRejectedField(await create(body), field);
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
    const otherAuth = await seedSet(["read"], { authKey: "other" });
    expect((await create({ scope_set_id: otherAuth })).status).toBe(404);
    expect((await create({ scope_set_id: otherIntegration })).status).toBe(404);
    expect((await create({ scope_set_id: foreignSet })).status).toBe(404);
    expect((await create({ scope_set_id: crypto.randomUUID() })).status).toBe(404);
    expect((await create({ auth_key: "unknown" })).status).toBe(404);
    expect((await create({ integration_package_id: "@myorg/missing" })).status).toBe(404);
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
  });

  it("stores fulfilled from the recipient's own connections, and pending again when the set grows", async () => {
    const otherUser = await memberContext(ctx, "member", "operator");
    await create({ recipient_user_ids: [operator.user.id, otherUser.user.id] });
    expect(await statusOf(operator.user.id)).toBe("pending");

    // Covers `read` (required) but not `write` (the set).
    const connection = await seedConnection(operator, ["read"]);
    await settle(operator);
    expect(await statusOf(operator.user.id)).toBe("pending");

    await db
      .update(integrationConnections)
      .set({ scopesGranted: ["read", "write"] })
      .where(eq(integrationConnections.id, connection));
    await settle(operator);
    expect(await statusOf(operator.user.id)).toBe("fulfilled");
    expect(await statusOf(otherUser.user.id)).toBe("pending");
    const [stored] = await db
      .select()
      .from(connectionRequestRecipients)
      .where(eq(connectionRequestRecipients.userId, operator.user.id));
    expect(stored?.fulfilledAt).not.toBeNull();
    expect(stored?.fulfilledConnectionId).toBe(connection);

    // Deleting the connection keeps the answer on record.
    await db.delete(integrationConnections).where(eq(integrationConnections.id, connection));
    const [kept] = await db
      .select()
      .from(connectionRequestRecipients)
      .where(eq(connectionRequestRecipients.userId, operator.user.id));
    expect(kept?.fulfilledAt).not.toBeNull();
    expect(kept?.fulfilledConnectionId).toBeNull();

    // The set grows: the recipient is judged again.
    await db.insert(integrationConnections).values({
      integrationId: PACKAGE,
      authKey: "google",
      accountId: "acct-again",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: operator.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { x: "secret" } }),
      scopesGranted: ["read", "write"],
      label: "Encore",
    });
    await db
      .update(integrationScopeSets)
      .set({ scopes: ["write", "admin"] })
      .where(eq(integrationScopeSets.id, setId));
    await renotifyScopeSetRequests(ctx.orgId, setId);
    expect(await statusOf(operator.user.id)).toBe("pending");
  });

  it("reads a recipient who lost the right to connect as unavailable, and pending again with it", async () => {
    await create({});
    const membership = and(
      eq(spaceMembers.spaceId, ctx.defaultSpaceId),
      eq(spaceMembers.userId, operator.user.id),
    );
    await db.update(spaceMembers).set({ presetRole: "viewer" }).where(membership);
    expect(await statusOf(operator.user.id)).toBe("unavailable");

    await db.update(spaceMembers).set({ presetRole: "operator" }).where(membership);
    expect(await statusOf(operator.user.id)).toBe("pending");
  });

  it("settles the connecting recipient's notice once the connection covers the request, and no co-recipient's", async () => {
    const other = await memberContext(ctx, "member", "operator");
    await create({ recipient_user_ids: [operator.user.id, other.user.id] });
    const connect = (scopesGranted: string[]) =>
      persistCredentialBundle(
        {
          kind: "insert",
          scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
          actor: { type: "user", id: operator.user.id },
        },
        {
          credentials: { x: "secret" },
          packageId: PACKAGE,
          authKey: "google",
          accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
          scopesGranted,
        },
      );
    const readAtOf = async (userId: string) =>
      (await notices()).find((n) => n.recipientId === userId)?.readAt;

    // Fewer scopes than the set asks for.
    await connect(["read"]);
    expect(await readAtOf(operator.user.id)).toBeNull();
    expect(await readAtOf(other.user.id)).toBeNull();

    await connect(["read", "write"]);
    expect(await readAtOf(operator.user.id)).not.toBeNull();
    expect(await readAtOf(other.user.id)).toBeNull();
  });

  it("settles the notice when an existing connection is updated to cover the request", async () => {
    await create({});
    const connectionId = await seedConnection(operator, ["read"]);
    await persistCredentialBundle(
      {
        kind: "update-owned",
        scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        actor: { type: "user", id: operator.user.id },
        connectionId,
        packageId: PACKAGE,
        authKey: "google",
      },
      {
        credentials: { x: "secret" },
        accountId: (await db.select().from(integrationConnections))[0]!.accountId,
        scopesGranted: ["read", "write"],
      },
    );
    expect((await notices())[0]?.readAt).not.toBeNull();
  });

  it("does not count a colleague's shared connection, nor one in another space", async () => {
    await create({});
    const colleague = await memberContext(ctx, "member", "operator");
    await seedConnection(colleague, ["read", "write"], { shared: true });
    await settle(operator);
    expect(await statusOf(operator.user.id)).toBe("pending");

    await db.insert(integrationConnections).values({
      integrationId: PACKAGE,
      authKey: "google",
      accountId: "acct-elsewhere",
      orgId: ctx.orgId,
      spaceId: (await seedSpace({ orgId: ctx.orgId, name: "Bravo" })).id,
      userId: operator.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { x: "secret" } }),
      scopesGranted: ["read", "write"],
      label: "Ailleurs",
    });
    await settle(operator);
    expect(await statusOf(operator.user.id)).toBe("pending");
  });

  it("notifies no recipient who already covers the request", async () => {
    const covered = await memberContext(ctx, "member", "operator");
    await seedConnection(covered, ["read", "write"]);
    const res = await create({ recipient_user_ids: [covered.user.id, operator.user.id] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as RequestBody;
    expect(body.recipients.find((r) => r.userId === covered.user.id)?.status).toBe("fulfilled");
    expect((await notices()).map((n) => n.recipientId)).toEqual([operator.user.id]);
  });

  it("asks again the recipients a change of the set's scopes leaves uncovered, and only them", async () => {
    const covered = await memberContext(ctx, "member", "operator");
    await seedConnection(covered, ["read", "write"]);
    await create({ recipient_user_ids: [covered.user.id, operator.user.id] });
    expect((await notices()).map((n) => n.recipientId)).toEqual([operator.user.id]);

    // The same set asks `covered` in a second space too, where no notice was written.
    const bravo = await seedSpace({ orgId: ctx.orgId, name: "Bravo" });
    await seedSpaceMember({ spaceId: bravo.id, userId: covered.user.id, presetRole: "operator" });
    const [bravoRequest] = await db
      .insert(connectionRequests)
      .values({
        orgId: ctx.orgId,
        spaceId: bravo.id,
        packageId: PACKAGE,
        authKey: "google",
        scopeSetId: setId,
      })
      .returning({ id: connectionRequests.id });
    await db
      .insert(connectionRequestRecipients)
      .values({ requestId: bravoRequest!.id, userId: covered.user.id });

    const patch = (body: Record<string, unknown>) =>
      app.request(`/api/org-integrations/${PACKAGE}/scope-sets/${setId}`, {
        method: "PATCH",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // A rename moves nothing.
    expect((await patch({ name: "Écriture étendue" })).status).toBe(200);
    expect(await notices()).toHaveLength(1);

    // `covered` no longer covers; `operator` already holds an unread notice.
    expect((await patch({ scopes: ["write", "admin"] })).status).toBe(200);
    expect(await statusOf(covered.user.id)).toBe("pending");
    const rows = await notices();
    expect(
      rows
        .filter((n) => n.spaceId === ctx.defaultSpaceId)
        .map((n) => n.recipientId)
        .sort(),
    ).toEqual([covered.user.id, operator.user.id].sort());
    expect(rows.filter((n) => n.spaceId === bravo.id).map((n) => n.recipientId)).toEqual([
      covered.user.id,
    ]);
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
    expect(data[0]!.recipients.map((r) => r.userId)).toEqual([operator.user.id]);

    await seedConnection(operator, ["read", "write"]);
    await settle(operator);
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

  it("refuses `received` and `decline` to a member who cannot connect (403)", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const viewer = await memberContext(ctx, "member", "viewer");
    const received = await app.request("/api/connection-requests/received", {
      headers: authHeaders(viewer),
    });
    expect(received.status).toBe(403);
    const decline = await app.request(`/api/connection-requests/${created.id}/decline`, {
      method: "POST",
      headers: authHeaders(viewer),
    });
    expect(decline.status).toBe(403);
  });

  it("lets a key holding integrations:connect decline for the member who created it", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: operator.user.id,
      scopes: ["integrations:connect"],
    });
    const decline = await app.request(`/api/connection-requests/${created.id}/decline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key.rawKey}` },
    });
    expect(decline.status).toBe(204);
    expect(await statusOf(operator.user.id)).toBe("declined");
  });

  it("serves an end-user acting through a key nothing: no requests, no decline", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const endUser = await seedEndUser({ spaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
    // The key's creator is the recipient; the end-user acting through it is nobody's recipient.
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: operator.user.id,
      scopes: ["integrations:connect"],
    });
    const asEndUser = { Authorization: `Bearer ${key.rawKey}`, "Appstrate-User": endUser.id };

    const received = await app.request("/api/connection-requests/received", {
      headers: asEndUser,
    });
    expect(received.status).toBe(200);
    expect(((await received.json()) as { data: unknown[] }).data).toEqual([]);
    const decline = await app.request(`/api/connection-requests/${created.id}/decline`, {
      method: "POST",
      headers: asEndUser,
    });
    expect(decline.status).toBe(404);
    const [row] = await db.select().from(connectionRequestRecipients);
    expect(row?.declinedAt).toBeNull();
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
    const statuses = Object.fromEntries(mine!.recipients.map((r) => [r.userId, r.status]));
    expect(statuses).toEqual({ [operator.user.id]: "declined", [other.user.id]: "pending" });
    expect(mine!.recipients.find((r) => r.userId === operator.user.id)?.declined_at).not.toBeNull();

    const rows = await notices();
    expect(rows.find((n) => n.recipientId === operator.user.id)?.readAt).not.toBeNull();
    expect(rows.find((n) => n.recipientId === other.user.id)?.readAt).toBeNull();

    const received = await app.request("/api/connection-requests/received", {
      headers: authHeaders(operator),
    });
    expect(((await received.json()) as { data: unknown[] }).data).toEqual([]);
    expect(
      (await db.select().from(auditEvents)).some(
        (e) => e.action === "integration.connection_request.declined",
      ),
    ).toBe(true);

    // Connecting after a decline answers the request; the decline stays on record.
    await seedConnection(operator, ["read", "write"]);
    await settle(operator);
    expect(await statusOf(operator.user.id)).toBe("fulfilled");
    expect(
      (await list())[0]!.recipients.find((r) => r.userId === operator.user.id)?.declined_at,
    ).not.toBeNull();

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
        (e) => e.action === "integration.connection_request.cancelled",
      ),
    ).toBe(true);

    const again = await app.request(`/api/connection-requests/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(again.status).toBe(404);
  });

  it("refuses to delete a scope set an open request uses, listing it (409), then deletes it once closed", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const del = () =>
      app.request(`/api/org-integrations/${PACKAGE}/scope-sets/${setId}`, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });

    const refused = await del();
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { code: string; requests: { id: string }[] };
    expect(body.code).toBe("scope_set_in_use");
    expect(body.requests.map((r) => r.id)).toEqual([created.id]);
    expect(await db.select().from(connectionRequests)).toHaveLength(1);
    expect(await notices()).toHaveLength(1);

    // The only recipient connects: the request is closed and goes with the set.
    await seedConnection(operator, ["read", "write"]);
    await settle(operator);
    expect((await del()).status).toBe(204);
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
    expect(await db.select().from(connectionRequestRecipients)).toHaveLength(0);
    expect(await notices()).toHaveLength(0);
  });

  it("paginates `received` with a real hasMore", async () => {
    for (let i = 0; i < 3; i++) {
      const set = await seedSet(["write"]);
      await create({ scope_set_id: set });
    }
    const page = async (query: string) =>
      (await (
        await app.request(`/api/connection-requests/received${query}`, {
          headers: authHeaders(operator),
        })
      ).json()) as { data: RequestBody[]; hasMore: boolean };
    const first = await page("?limit=2");
    expect(first.data).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const second = await page("?limit=2&offset=2");
    expect(second.data).toHaveLength(1);
    expect(second.hasMore).toBe(false);
  });

  // PGlite runs one statement at a time, so only a real PostgreSQL can show the wait: the
  // deletion holds the set's row lock in an open transaction, the creation must WAIT on it
  // (`pg_locks`), then answer 404 and leave no request nor notice once the deletion commits.
  // Read outside the transaction, the set would pass and the insert fail on its foreign key.
  it.skipIf(isEmbeddedDb)("waits for a deletion of its scope set, then answers 404", async () => {
    const locked = Promise.withResolvers<number>();
    const released = Promise.withResolvers<void>();
    const deletion = db.transaction(async (tx) => {
      await tx.delete(integrationScopeSets).where(eq(integrationScopeSets.id, setId));
      locked.resolve(await backendPid(tx));
      await released.promise;
    });
    const pid = await locked.promise;
    const creating = create({});
    await waitsOn(pid);
    released.resolve();
    await deletion;

    expect((await creating).status).toBe(404);
    expect(await db.select().from(connectionRequests)).toHaveLength(0);
    expect(await notices()).toHaveLength(0);
  });

  it("refuses to create or cancel with a credential that is not a dashboard session", async () => {
    const created = (await (await create({})).json()) as RequestBody;
    const { rawKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["connection-requests:read", "connection-requests:write"],
    });
    const asKey = { Authorization: `Bearer ${rawKey}`, "Content-Type": "application/json" };

    const post = await create({}, asKey);
    expect(post.status).toBe(403);
    expect(((await post.json()) as { code: string }).code).toBe("dashboard_session_required");
    const del = await app.request(`/api/connection-requests/${created.id}`, {
      method: "DELETE",
      headers: asKey,
    });
    expect(del.status).toBe(403);
    expect(((await del.json()) as { code: string }).code).toBe("dashboard_session_required");

    expect(await db.select().from(connectionRequests)).toHaveLength(1);
  });

  it("lists the members who can be asked: connect holders, by name then email", async () => {
    const builder = await memberContext(ctx, "member", "builder");
    const viewer = await memberContext(ctx, "member", "viewer");

    const res = await app.request("/api/connection-requests/recipients", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      object: string;
      data: { userId: string; name: string; email: string }[];
    };
    expect(body.object).toBe("list");
    const ids = body.data.map((m) => m.userId);
    expect(ids).toEqual(expect.arrayContaining([ctx.user.id, operator.user.id, builder.user.id]));
    expect(ids).not.toContain(viewer.user.id);
    const sorted = [...body.data].sort(
      (a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email),
    );
    expect(body.data.map((m) => m.name)).toEqual(sorted.map((m) => m.name));

    // A builder lacks `space-members:read` and still gets the list it picks recipients from.
    const asBuilder = await app.request("/api/connection-requests/recipients", {
      headers: authHeaders(builder),
    });
    expect(asBuilder.status).toBe(200);
    expect(
      ((await asBuilder.json()) as { data: { userId: string }[] }).data.map((m) => m.userId),
    ).toContain(operator.user.id);

    const asOperator = await app.request("/api/connection-requests/recipients", {
      headers: authHeaders(operator),
    });
    expect(asOperator.status).toBe(403);
  });

  it("paginates the list: limit and offset, hasMore while rows remain", async () => {
    const first = (await (await create({})).json()) as RequestBody;
    const second = (await (await create({})).json()) as RequestBody;

    const page = await app.request("/api/connection-requests?limit=1", {
      headers: authHeaders(ctx),
    });
    const head = (await page.json()) as { data: RequestBody[]; hasMore: boolean };
    expect(head.data.map((r) => r.id)).toEqual([second.id]);
    expect(head.hasMore).toBe(true);

    const next = await app.request("/api/connection-requests?limit=1&offset=1", {
      headers: authHeaders(ctx),
    });
    const tail = (await next.json()) as { data: RequestBody[]; hasMore: boolean };
    expect(tail.data.map((r) => r.id)).toEqual([first.id]);
    expect(tail.hasMore).toBe(false);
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
    // A recipient who can connect in Bravo too still finds nothing of the other space's request.
    await seedSpaceMember({ spaceId: bravo.id, userId: operator.user.id, presetRole: "operator" });
    const decline = await app.request(`/api/connection-requests/${id}/decline`, {
      method: "POST",
      headers: { ...authHeaders(operator), "X-Space-Id": bravo.id },
    });
    expect(decline.status).toBe(404);
    const recipients = await db
      .select()
      .from(connectionRequestRecipients)
      .where(eq(connectionRequestRecipients.requestId, id));
    expect(recipients).toHaveLength(1);
    expect(recipients[0]!.declinedAt).toBeNull();
  });
});
