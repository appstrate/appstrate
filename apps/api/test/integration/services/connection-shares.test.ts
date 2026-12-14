// SPDX-License-Identifier: Apache-2.0

/**
 * `shareConnection` / `unshareConnection`: one `integration_connection_shares` row per
 * (connection, space). Only the owner shares; the owner or a governor of the request space
 * withdraws. The service enforces team-only targets, no end-user sharing and confinement of
 * space-scoped rows to their own space.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { z } from "zod";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedShares, testCaller } from "../../helpers/connection-shares.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestOrg,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  WHOLE_ORG_ACCESS,
  seedAgent,
  seedEndUser,
  seedOAuthClient,
  seedPackage,
  seedSpacePackage,
  seedSchedule,
  seedSpace,
  seedSpaceGrant,
} from "../../helpers/seed.ts";
import {
  auditEvents,
  integrationConnectionShares,
  organizationMembers,
  integrationConnections,
  integrationPins,
  schedules,
} from "@appstrate/db/schema";
import type { Permission } from "../../../src/lib/permissions.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import {
  setConnectionAccess,
  shareConnection,
  unshareConnection,
} from "../../../src/services/connection-shares.ts";
import { sharedInSpace, type ConnectionCaller } from "../../../src/services/connection-reach.ts";
import {
  assertReconnectClientReach,
  reconnectClientNeeds,
  credentialRevision,
  listedConnectionActions,
  loadConnectionShares,
} from "../../../src/services/integration-connections.ts";
import { setIntegrationOAuthClientAccess } from "../../../src/services/oauth-clients.ts";

import { createSpace } from "../../../src/services/spaces.ts";
import { getTestApp } from "../../helpers/app.ts";
import { removeMember, updateMemberRole } from "../../../src/services/organizations.ts";

const INTEGRATION = "@official/gmail";

const CONNECT: ReadonlySet<Permission> = new Set<Permission>(["integrations:connect"]);
const GOVERN: ReadonlySet<Permission> = new Set<Permission>([
  "integrations:connect",
  "integrations:configure",
]);
const NOTHING: ReadonlySet<Permission> = new Set<Permission>();

/** A connection serving `spaceId`: org-scoped, connected from it, or scoped to it. */
async function seedConnection(opts: {
  spaceId: string;
  orgScope?: boolean;
  userId?: string | null;
  endUserId?: string | null;
}): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: "google",
      accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
      orgId: sql`(SELECT org_id FROM spaces WHERE id = ${opts.spaceId})`,
      spaceId: opts.orgScope ? null : opts.spaceId,
      originSpaceId: opts.orgScope ? opts.spaceId : null,
      userId: opts.userId ?? null,
      endUserId: opts.endUserId ?? null,
      credentialsEncrypted: "x",
      scopesGranted: ["openid", "email"],
      label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

async function sharesOf(connectionId: string) {
  return db
    .select({ spaceId: integrationConnectionShares.spaceId })
    .from(integrationConnectionShares)
    .where(eq(integrationConnectionShares.connectionId, connectionId));
}

/** Where the row is shared, as every reader computes it: explicit shares and `all_team_spaces`. */
async function reachOf(connectionId: string): Promise<string[]> {
  return ((await loadConnectionShares(db, [connectionId])).get(connectionId) ?? []).sort();
}

/** Does the row serve `spaceId` as a shared row (shared, and inside its minting client's reach)? */
async function servedIn(connectionId: string, spaceId: string): Promise<boolean> {
  const rows = await db
    .select({ id: integrationConnections.id })
    .from(integrationConnections)
    .where(and(eq(integrationConnections.id, connectionId), sharedInSpace(spaceId)));
  return rows.length > 0;
}

/** The access door of the service: the team axis and the spaces chosen one by one, together. */
function setAxis(input: {
  connectionId: string;
  integrationId: string | null;
  caller: ConnectionCaller;
  enabled: boolean;
  spaceIds?: string[];
}) {
  const { enabled, spaceIds, ...edit } = input;
  return setConnectionAccess({
    ...edit,
    access: { allTeamSpaces: enabled, spaceIds: spaceIds ?? [] },
  });
}

async function seedShare(connectionId: string, spaceId: string): Promise<void> {
  await seedShares(connectionId, [spaceId]);
}

describe("connection shares", () => {
  let ctx: TestContext;
  let here: string;
  let other: string;
  let memberId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "sharesorg" });
    here = ctx.defaultSpaceId;
    other = (await seedSpace({ orgId: ctx.orgId, name: "Other" })).id;
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    const member = await createTestUser();
    memberId = member.id;
    await addOrgMember(ctx.orgId, member.id);
  });

  const person = (id: string): Actor => ({ type: "user", id });

  /** The owner on the account surface (no request space), holding `permissions` in every target. */
  const owner = (permissions = CONNECT): ConnectionCaller =>
    testCaller(
      { kind: "person", binding: null, actor: person(memberId) },
      { permissionsIn: async () => permissions },
    );

  /** The org owner governing `here`, never the row's owner. */
  const governor = (): ConnectionCaller =>
    testCaller(
      { kind: "person", binding: null, actor: person(ctx.user.id) },
      { spaceId: here, governs: true, permissionsIn: async () => GOVERN },
    );

  const orgOwner = () =>
    testCaller(
      { kind: "person", binding: null, actor: person(ctx.user.id) },
      {
        canShareAllTeamSpaces: () => true,
        permissionsIn: async () => GOVERN,
      },
    );

  it("shares all team spaces until the axis is turned off; an item withdrawal under the axis is a 409", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    const app = await getTestApp();
    const response = await app.request("/api/me/connections/" + id + "/access", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ all_team_spaces: true, space_ids: [] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ all_team_spaces: true, space_ids: [] });
    // The policy is computed: no share row, every team space reached, the future ones too.
    expect(await sharesOf(id)).toEqual([]);
    expect(await reachOf(id)).toEqual([here, other].sort());
    const future = await createSpace(ctx.orgId, { name: "Future team" }, ctx.user.id);
    expect(await sharesOf(id)).toEqual([]);
    expect(await reachOf(id)).toContain(future.id);
    expect(await servedIn(id, future.id)).toBe(true);
    // The axis covers the space: the item door refuses (409) and nothing changes.
    await expect(unshareConnection({ ...input, spaceId: other })).rejects.toMatchObject({
      status: 409,
      code: "space_covered_by_axis",
    });
    const [still] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(still!.allTeamSpaces).toBe(true);
    await setAxis({ ...input, enabled: false, spaceIds: [here, future.id] });
    const specificFuture = await createSpace(ctx.orgId, { name: "Another team" });
    expect(await reachOf(id)).toEqual([here, future.id].sort());
    expect(await reachOf(id)).not.toContain(specificFuture.id);
    const [specific] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(specific!.allTeamSpaces).toBe(false);
    const before = await reachOf(id);
    await setAxis({ ...input, enabled: false, spaceIds: before });
    const excludedFuture = await createSpace(ctx.orgId, { name: "Not auto-shared" });
    expect(await reachOf(id)).toEqual(before);
    expect(await reachOf(id)).not.toContain(excludedFuture.id);
  });

  it("leaving the all-team-spaces axis keeps exactly the spaces the body names", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    await setAxis({ ...input, enabled: true });
    const future = await createSpace(ctx.orgId, { name: "Future team" });
    const left = await setAxis({ ...input, enabled: false, spaceIds: [other, future.id] });
    expect(left.changed).toBe(true);
    expect(left.after).toEqual({ allTeamSpaces: false, spaceIds: [other, future.id].sort() });
    expect(left.left).toEqual([here]);
    expect((await sharesOf(id)).map((s) => s.spaceId).sort()).toEqual([other, future.id].sort());
    expect(await reachOf(id)).toEqual([other, future.id].sort());
    const later = await createSpace(ctx.orgId, { name: "After leaving" });
    expect(await reachOf(id)).not.toContain(later.id);
  });

  it("unsharing one space while the flag is on is a 409 space_covered_by_axis and changes nothing", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    await setAxis({ ...input, enabled: true });
    await createSpace(ctx.orgId, { name: "Third" });
    await expect(unshareConnection({ ...input, spaceId: other })).rejects.toMatchObject({
      status: 409,
      code: "space_covered_by_axis",
    });
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(row!.allTeamSpaces).toBe(true);
    expect(await sharesOf(id)).toEqual([]);
    expect(await servedIn(id, other)).toBe(true);
    // Through the axis door the same withdrawal is allowed.
    await setAxis({ ...input, enabled: false, spaceIds: [here] });
    expect(await servedIn(id, other)).toBe(false);
    expect(await servedIn(id, here)).toBe(true);
    // Withdrawing it again is a no-op.
    expect((await unshareConnection({ ...input, spaceId: other })).removed).toBe(false);
  });

  it("narrowing the minting client drops the space from a flagged connection, disables the owner's schedule there, and a reconnect through it succeeds", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    const clientId = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "google",
      access: WHOLE_ORG_ACCESS,
    });
    await db
      .update(integrationConnections)
      .set({ clientRef: clientId })
      .where(eq(integrationConnections.id, id));
    await setAxis({ ...input, enabled: true });
    expect(await servedIn(id, other)).toBe(true);
    const AGENT = "@sharesorg/agent-other";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: other });
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: other,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [id] },
    });

    const unrelated = await createSpace(ctx.orgId, { name: "Unrelated" });
    // The client now names `unrelated` alone among the team spaces.
    await setIntegrationOAuthClientAccess(
      ctx.orgId,
      INTEGRATION,
      clientId,
      { allTeamSpaces: false, spaceIds: [unrelated.id] },
      { configuresOrg: true, configuresSpace: () => true },
      new Set([here, other, unrelated.id]),
    );

    // The flag stays on, the client no longer reaches `other`: the connection stops serving it.
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(row!.allTeamSpaces).toBe(true);
    expect(await servedIn(id, other)).toBe(false);
    expect((await reachOf(id)).sort()).toEqual([here, unrelated.id].sort());
    const [disabled] = await db
      .select({ enabled: schedules.enabled })
      .from(schedules)
      .where(eq(schedules.id, schedule.id));
    expect(disabled?.enabled).toBe(false);
    await expect(
      assertReconnectClientReach({ orgId: ctx.orgId, spaceId: here }, id, clientId),
    ).resolves.toBeUndefined();
  });

  it("a space blocking member connections still counts where the owner's schedule names the row: a reconnect through a client not reaching it is refused", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const wide = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "google",
      access: WHOLE_ORG_ACCESS,
    });
    await db
      .update(integrationConnections)
      .set({ clientRef: wide })
      .where(eq(integrationConnections.id, id));
    const AGENT = "@sharesorg/agent-blocked";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: other });
    await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: other,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [id] },
    });
    await seedSpacePackage(other, INTEGRATION, { blockUserConnections: true });
    const homeOnly = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "google",
    });
    // Lifting the block would bind the row in `other` again: the client must reach it.
    await expect(
      assertReconnectClientReach({ orgId: ctx.orgId, spaceId: here }, id, homeOnly),
    ).rejects.toMatchObject({ status: 409, code: "client_reach_too_narrow" });
  });

  it("a reconnect from here needs here, its shares and where a schedule names it, not every space it reaches", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third" })).id;
    await seedShares(id, [third]);
    const AGENT = "@sharesorg/agent-used";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: other });
    await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: other,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [id] },
    });
    const needs = await reconnectClientNeeds(db, { orgId: ctx.orgId, spaceId: here }, id);
    expect(needs?.spaceIds).toEqual([here, ...[other, third].sort()]);
    expect(
      await reconnectClientNeeds(db, { orgId: ctx.orgId, spaceId: here }, crypto.randomUUID()),
    ).toBeNull();
  });

  it("an owner who may not turn the team axis on may still turn it off", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await db
      .update(integrationConnections)
      .set({ allTeamSpaces: true })
      .where(eq(integrationConnections.id, id));
    const input = { connectionId: id, integrationId: INTEGRATION, caller: owner(GOVERN) };

    await expect(setAxis({ ...input, enabled: false })).resolves.toMatchObject({
      changed: true,
      after: { allTeamSpaces: false, spaceIds: [] },
    });
    await expect(setAxis({ ...input, enabled: true })).rejects.toMatchObject({ status: 403 });
  });

  it("a governor's withdrawal under the axis is refused (409), the axis turned off then selects the spaces", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await db
      .update(organizationMembers)
      .set({ role: "admin" })
      .where(
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, memberId)),
      );
    await setAxis({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: { ...owner(GOVERN), canShareAllTeamSpaces: () => true },
      enabled: true,
    });
    await expect(
      unshareConnection({
        connectionId: id,
        integrationId: INTEGRATION,
        caller: governor(),
        spaceId: here,
      }),
    ).rejects.toMatchObject({ status: 409, code: "space_covered_by_axis" });
    await setAxis({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: { ...owner(GOVERN), canShareAllTeamSpaces: () => true },
      enabled: false,
      spaceIds: [here, other],
    });
    const { connection, removed } = await unshareConnection({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: governor(),
      spaceId: here,
    });
    expect(removed).toBe(true);
    expect(connection.allTeamSpaces).toBe(false);
    expect((await sharesOf(id)).map((s) => s.spaceId)).toEqual([other]);
    const future = await createSpace(ctx.orgId, { name: "Unselected future" });
    expect((await sharesOf(id)).some((s) => s.spaceId === future.id)).toBe(false);
  });

  it("refuses sharing into a personal space through either route and omits it from targets", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "My private space",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const app = await getTestApp();
    for (const path of [
      `/api/me/connections/${id}/shares/${personal.id}`,
      `/api/integrations/${INTEGRATION}/connections/${id}/shares/${personal.id}`,
    ]) {
      const response = await app.request(path, { method: "PUT", headers: authHeaders(ctx) });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_share_target" });
    }
    for (const path of ["/api/me/connections", `/api/integrations/${INTEGRATION}/connections`]) {
      const response = await app.request(path, { headers: authHeaders(ctx) });
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(personal.id);
    }
    expect(await sharesOf(id)).toEqual([]);
  });

  it("a withdrawal with nothing to remove preserves all-space mode", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    await setAxis({ ...input, enabled: true });
    const personal = await seedSpace({
      orgId: ctx.orgId,
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const before = (
      await db.select().from(integrationConnections).where(eq(integrationConnections.id, id))
    )[0]!;
    const result = await unshareConnection({ ...input, spaceId: personal.id });
    expect(result.removed).toBe(false);
    expect(result.connection.allTeamSpaces).toBe(true);
    expect(result.connection.updatedAt).toEqual(before.updatedAt);
  });

  it("re-enabling all-space sharing after a selection reaches every team space again", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const input = { connectionId: id, integrationId: INTEGRATION, caller: orgOwner() };
    await setAxis({ ...input, enabled: true });
    await setAxis({ ...input, enabled: false, spaceIds: [here] });
    expect((await sharesOf(id)).map((s) => s.spaceId)).toEqual([here]);
    await setAxis({ ...input, enabled: true });
    expect(await reachOf(id)).toEqual([here, other].sort());
  });

  it("unchanged policy requests do not touch the row or add audit events", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const app = await getTestApp();
    const put = (enabled: boolean) =>
      app.request(`/api/me/connections/${id}/access`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ all_team_spaces: enabled, space_ids: [] }),
      });
    for (const enabled of [true, false]) {
      expect((await put(enabled)).status).toBe(200);
      const [before] = await db
        .select()
        .from(integrationConnections)
        .where(eq(integrationConnections.id, id));
      const auditsBefore = await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, id));
      expect((await put(enabled)).status).toBe(200);
      const [after] = await db
        .select()
        .from(integrationConnections)
        .where(eq(integrationConnections.id, id));
      expect(after!.updatedAt).toEqual(before!.updatedAt);
      expect(await db.select().from(auditEvents).where(eq(auditEvents.resourceId, id))).toEqual(
        auditsBefore,
      );
    }
  });

  it("role preview refuses global consent on both doors and hides the offered action", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const app = await getTestApp();
    await seedSpace({ orgId: ctx.orgId, name: "Private team", visibility: "private" });
    for (const role of ["member", "guest"]) {
      const headers = {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
        "X-View-As": `org_role=${role}`,
      };
      for (const path of [
        `/api/me/connections/${id}/access`,
        `/api/integrations/${INTEGRATION}/connections/${id}/access`,
      ]) {
        const response = await app.request(path, {
          method: "PUT",
          headers,
          body: JSON.stringify({ all_team_spaces: true, space_ids: [] }),
        });
        expect(response.status).toBe(403);
        expect(response.headers.get("X-View-As-Active")).toBe("1");
      }
      for (const path of ["/api/me/connections", `/api/integrations/${INTEGRATION}/connections`]) {
        const response = await app.request(path, { headers });
        expect(response.status).toBe(
          role === "guest" && path !== "/api/me/connections" ? 403 : 200,
        );
        // The action, not the `all_team_spaces` field every owner row carries.
        expect(await response.text()).not.toMatch(
          /"allowed_actions":\[[^\]]*"share_all_team_spaces"/,
        );
      }
    }
    expect(await sharesOf(id)).toEqual([]);
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(row!.allTeamSpaces).toBe(false);
    const response = await app.request(`/api/me/connections/${id}/access`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ all_team_spaces: true, space_ids: [] }),
    });
    expect(response.status).toBe(200);
  });

  it("account listing applies preview only to its selected organization", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    const elsewhere = await createTestOrg(ctx.user.id);
    const otherId = await seedConnection({
      spaceId: elsewhere.defaultSpaceId,
      orgScope: true,
      userId: ctx.user.id,
    });
    const app = await getTestApp();
    const response = await app.request("/api/me/connections", {
      headers: { ...authHeaders(ctx), "X-View-As": "org_role=member" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-View-As-Active")).toBe("1");
    const body = z
      .object({
        data: z.array(
          z.object({
            connections: z.array(
              z.object({ connection_id: z.string(), allowed_actions: z.array(z.string()) }),
            ),
          }),
        ),
      })
      .parse(await response.json());
    const rows = body.data.flatMap((group) => group.connections);
    expect(rows.find((row) => row.connection_id === id)!.allowed_actions).not.toContain(
      "share_all_team_spaces",
    );
    expect(rows.find((row) => row.connection_id === otherId)!.allowed_actions).toContain(
      "share_all_team_spaces",
    );
  });

  it("refuses a member, another owner, a space-scoped row and a delegated credential", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    for (const [caller, status] of [
      [owner(GOVERN), 403],
      [orgOwner(), 404],
      [
        testCaller(
          {
            kind: "delegated",
            actor: person(memberId),
            binding: { orgId: ctx.orgId, spaceIds: null },
          },
          { canShareAllTeamSpaces: () => true },
        ),
        403,
      ],
    ] as const) {
      await expect(
        setAxis({
          connectionId: id,
          integrationId: INTEGRATION,
          caller,
          enabled: true,
        }),
      ).rejects.toMatchObject({ status });
    }
    const scoped = await seedConnection({ spaceId: here, userId: ctx.user.id });
    await expect(
      setAxis({
        connectionId: scoped,
        integrationId: INTEGRATION,
        caller: orgOwner(),
        enabled: true,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await sharesOf(id)).toEqual([]);
  });

  it("never shares another organization's new spaces or personal spaces", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Private",
      ownerUserId: memberId,
      visibility: "private",
    });
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    await setAxis({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: orgOwner(),
      enabled: true,
    });
    const elsewhere = await createTestContext({ orgSlug: "elsewhere" });
    const foreign = await createSpace(elsewhere.orgId, { name: "Foreign" });
    expect(await reachOf(id)).toEqual([here, other].sort());
    expect(await reachOf(id)).not.toContain(personal.id);
    expect(await reachOf(id)).not.toContain(foreign.id);
  });

  it("a connection shared with a team never serves the personal space of a member who runs agents there", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Private",
      ownerUserId: memberId,
      visibility: "private",
    });
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: other,
      userId: memberId,
      permissions: ["agents:run"],
    });
    const shared = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await shareConnection({
      connectionId: shared,
      spaceId: other,
      integrationId: INTEGRATION,
      caller: owner(),
    });
    expect(await servedIn(shared, other)).toBe(true);
    expect(await servedIn(shared, personal.id)).toBe(false);
    const everywhere = await seedConnection({ spaceId: here, orgScope: true, userId: ctx.user.id });
    await setAxis({
      connectionId: everywhere,
      integrationId: INTEGRATION,
      caller: orgOwner(),
      enabled: true,
    });
    expect(await servedIn(everywhere, other)).toBe(true);
    expect(await servedIn(everywhere, personal.id)).toBe(false);
  });

  it("revokes all-spaces sharing when the owner loses org administration", async () => {
    await db
      .update(organizationMembers)
      .set({ role: "admin" })
      .where(
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, memberId)),
      );
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await setAxis({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: { ...owner(GOVERN), canShareAllTeamSpaces: () => true },
      enabled: true,
    });
    await updateMemberRole(ctx.orgId, memberId, "member", {
      userId: ctx.user.id,
      firstPartySession: true,
    });
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(row!.allTeamSpaces).toBe(false);
    // No client states the access: the team spaces it reached stay as explicit shares.
    expect((await sharesOf(id)).map((s) => s.spaceId).sort()).toEqual([here, other].sort());
    const future = await createSpace(ctx.orgId, { name: "After demotion" });
    expect((await sharesOf(id)).some((s) => s.spaceId === future.id)).toBe(false);
    expect(await reachOf(id)).toEqual([here, other].sort());
  });

  it("clears all-spaces consent on departure so reinviting an admin cannot silently restore it", async () => {
    await db
      .update(organizationMembers)
      .set({ role: "admin" })
      .where(
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, memberId)),
      );
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await setAxis({
      connectionId: id,
      integrationId: INTEGRATION,
      caller: { ...owner(GOVERN), canShareAllTeamSpaces: () => true },
      enabled: true,
    });
    await removeMember(ctx.orgId, memberId, { userId: ctx.user.id, firstPartySession: true });
    await addOrgMember(ctx.orgId, memberId, "admin");
    await createSpace(ctx.orgId, { name: "After re-invite" });
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, id));
    expect(row!.allTeamSpaces).toBe(false);
    // The departed owner reaches no space: the materialized shares are withdrawn with the rest.
    expect(await sharesOf(id)).toEqual([]);
  });

  it("the owner shares once: added, then idempotent, one row", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    const first = await shareConnection({
      connectionId: id,
      spaceId: other,
      integrationId: INTEGRATION,
      caller: owner(),
    });
    expect(first.added).toBe(true);
    const second = await shareConnection({
      connectionId: id,
      spaceId: other,
      integrationId: INTEGRATION,
      caller: owner(),
    });
    expect(second.added).toBe(false);
    expect(await sharesOf(id)).toEqual([{ spaceId: other }]);
  });

  it("refuses a governor's share of a colleague's row (403)", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(id, here);
    await expect(
      shareConnection({
        connectionId: id,
        spaceId: here,
        integrationId: INTEGRATION,
        caller: governor(),
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a space-scoped row into another space (400 invalid_share_target)", async () => {
    const id = await seedConnection({ spaceId: here, userId: memberId });
    await expect(
      shareConnection({
        connectionId: id,
        spaceId: other,
        integrationId: INTEGRATION,
        caller: owner(),
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_share_target" });
    expect(await sharesOf(id)).toEqual([]);
  });

  it("refuses an end user's row (409 end_user_connection_not_shareable)", async () => {
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: here, externalId: "ext-eu" });
    const id = await seedConnection({ spaceId: here, endUserId: endUser.id });
    const actor: Actor = { type: "end_user", id: endUser.id };
    await expect(
      shareConnection({
        connectionId: id,
        spaceId: here,
        integrationId: INTEGRATION,
        caller: testCaller(
          { kind: "delegated", actor, binding: { orgId: ctx.orgId, spaceIds: [here] } },
          { spaceId: here, permissionsIn: async () => CONNECT },
        ),
      }),
    ).rejects.toMatchObject({ status: 409, code: "end_user_connection_not_shareable" });
  });

  it("refuses a target where the owner lacks integrations:connect (403)", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await expect(
      shareConnection({
        connectionId: id,
        spaceId: other,
        integrationId: INTEGRATION,
        caller: owner(NOTHING),
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await sharesOf(id)).toEqual([]);
  });

  it("a target blocking user connections takes a sharer configuring it there", async () => {
    await seedSpacePackage(other, INTEGRATION, { blockUserConnections: true });
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await expect(
      shareConnection({
        connectionId: id,
        spaceId: other,
        integrationId: INTEGRATION,
        caller: owner(CONNECT),
      }),
    ).rejects.toMatchObject({ status: 403, code: "connection_blocked_by_admin" });
    const { added } = await shareConnection({
      connectionId: id,
      spaceId: other,
      integrationId: INTEGRATION,
      caller: owner(GOVERN),
    });
    expect(added).toBe(true);
  });

  it("the access door keeps a share it would refuse today, and judges one withdrawn meanwhile as added", async () => {
    await seedSpacePackage(other, INTEGRATION, { blockUserConnections: true });
    const kept = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(kept, other);
    await setConnectionAccess({
      connectionId: kept,
      integrationId: INTEGRATION,
      caller: owner(CONNECT),
      access: { allTeamSpaces: false, spaceIds: [here, other] },
    });
    expect(await reachOf(kept)).toEqual([here, other].sort());

    const raced = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(raced, other);
    // The share goes while the door judges the request, before its transaction.
    let withdrawn = false;
    const caller = owner();
    caller.permissionsIn = async () => {
      if (!withdrawn) {
        withdrawn = true;
        await db
          .delete(integrationConnectionShares)
          .where(eq(integrationConnectionShares.connectionId, raced));
      }
      return CONNECT;
    };
    await expect(
      setConnectionAccess({
        connectionId: raced,
        integrationId: INTEGRATION,
        caller,
        access: { allTeamSpaces: false, spaceIds: [here, other] },
      }),
    ).rejects.toMatchObject({ status: 403, code: "connection_blocked_by_admin" });
    expect(await sharesOf(raced)).toEqual([]);
  });

  it("a governor withdraws a colleague's share here, never another space's (403)", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(id, here);
    await seedShare(id, other);
    await expect(
      unshareConnection({
        connectionId: id,
        spaceId: other,
        integrationId: INTEGRATION,
        caller: governor(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    const { removed } = await unshareConnection({
      connectionId: id,
      spaceId: here,
      integrationId: INTEGRATION,
      caller: governor(),
    });
    expect(removed).toBe(true);
    expect((await sharesOf(id)).map((s) => s.spaceId)).toEqual([other]);
  });

  it("offers a governor unshare_here on an explicit share, never on a team space the axis covers", async () => {
    const shared = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(shared, here);
    const axis = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await db
      .update(integrationConnections)
      .set({ allTeamSpaces: true })
      .where(eq(integrationConnections.id, axis));
    // Explicitly shared here too: the axis still covers it, so a withdrawal is a 409.
    await seedShare(axis, here);
    const listed = async (id: string) => {
      const [row] = await db
        .select({ ...getTableColumns(integrationConnections), credentialRevision })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, id));
      const actionsOf = await listedConnectionActions(
        { orgId: ctx.orgId, spaceId: here },
        governor(),
        "owner",
        [row!],
      );
      return actionsOf(row!, await reachOf(id));
    };
    expect(await reachOf(axis)).toContain(here);
    expect(await listed(shared)).toContain("unshare_here");
    expect(await listed(axis)).not.toContain("unshare_here");
  });

  it("refuses withdrawing a share an admin pin of that space names (409 connection_pinned)", async () => {
    const AGENT = "@sharesorg/pinned-agent";
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent", homeSpaceId: here });
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(id, here);
    await db.insert(integrationPins).values({
      spaceId: here,
      packageId: AGENT,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: [id],
    });
    await seedShare(id, other);
    await expect(
      unshareConnection({
        connectionId: id,
        spaceId: here,
        integrationId: INTEGRATION,
        caller: owner(),
      }),
    ).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
    // The access door judges the same pin on the spaces its body drops.
    await expect(
      setConnectionAccess({
        connectionId: id,
        integrationId: INTEGRATION,
        caller: owner(),
        access: { allTeamSpaces: false, spaceIds: [other] },
      }),
    ).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
    expect((await sharesOf(id)).map((s) => s.spaceId).sort()).toEqual([here, other].sort());
  });

  it("withdrawing a share that does not exist reports removed: false", async () => {
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    const result = await unshareConnection({
      connectionId: id,
      spaceId: other,
      integrationId: INTEGRATION,
      caller: owner(),
    });
    expect(result).toMatchObject({ removed: false, disabledScheduleIds: [] });
  });

  it("disables another member's enabled schedule naming the row in the withdrawn space", async () => {
    const AGENT = "@sharesorg/share-agent";
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent", homeSpaceId: here });
    const id = await seedConnection({ spaceId: here, orgScope: true, userId: memberId });
    await seedShare(id, here);
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: here,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [id] },
    });

    const { disabledScheduleIds } = await unshareConnection({
      connectionId: id,
      spaceId: here,
      integrationId: INTEGRATION,
      caller: owner(),
    });

    expect(disabledScheduleIds).toEqual([schedule.id]);
    const [row] = await db
      .select({ enabled: schedules.enabled, reason: schedules.disabledReason })
      .from(schedules)
      .where(eq(schedules.id, schedule.id));
    expect(row).toEqual({ enabled: false, reason: "connection_unshared" });
  });
});
