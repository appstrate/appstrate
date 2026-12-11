// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's admin pins (#2650): `GET`/`PUT`/`DELETE /api/org-integrations/{scope}/{name}/pins…`.
 * The admin pin in force in a team space is its own, else the organization's; a personal space
 * inherits none (`services/admin-pins-in-force.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  integrationPins,
  orgIntegrationPins,
  schedules,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedOAuthClient,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { ensurePersonalSpaceFor } from "../../../src/services/spaces.ts";
import { adminPinsInForce, teamSpaceIds } from "../../../src/services/admin-pins-in-force.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";

const app = getTestApp();

const AGENT = "@orgpin/agent";
const INTEGRATION = "@orgpin/svc";
const ORG_PIN_PATH = `/api/org-integrations/${INTEGRATION}/pins/${AGENT}`;

let ctx: TestContext;
/** A second team space running the agent, holding no pin of its own unless a test writes one. */
let team: string;
let personal: string;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "orgpin" });
  await seedConnectionTestIntegration(ctx, INTEGRATION);
  await seedSchedulableAgent({
    id: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    manifest: {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.2",
      display_name: "Org pin agent",
      dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
      integrations_configuration: { [INTEGRATION]: { tools: ["search"] } },
    },
  });
  team = (await seedSpace({ orgId: ctx.orgId, name: "Ventes" })).id;
  personal = (await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id)).id;
  for (const spaceId of [team, personal]) {
    await seedSpacePackage(spaceId, AGENT);
    await seedSpacePackage(spaceId, INTEGRATION);
  }
});

/**
 * A connection of `owner`'s organization shared with every team space: what an org pin may name
 * (unless `clientRef` names a client reaching fewer).
 */
async function orgConnection(
  opts: { owner?: TestContext; integrationId?: string; clientRef?: string } = {},
): Promise<string> {
  const id = await seedIntegrationConnection(opts.owner ?? ctx, opts.integrationId ?? INTEGRATION);
  await db
    .update(integrationConnections)
    .set({ spaceId: null, allTeamSpaces: true, clientRef: opts.clientRef ?? null })
    .where(eq(integrationConnections.id, id));
  return id;
}

const inSpace = (spaceId: string, as: TestContext = ctx) =>
  authHeaders(as, { "X-Space-Id": spaceId });

function putOrgPin(
  connectionIds: string[],
  open = false,
  headers: Record<string, string> = orgOnlyHeaders(ctx),
) {
  return app.request(ORG_PIN_PATH, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ connection_ids: connectionIds, allow_additional_connections: open }),
  });
}

const deleteOrgPin = (agent = AGENT) =>
  app.request(`/api/org-integrations/${INTEGRATION}/pins/${agent}`, {
    method: "DELETE",
    headers: orgOnlyHeaders(ctx),
  });

const getOrgPin = (as: TestContext = ctx, agent = AGENT, integration = INTEGRATION) =>
  app.request(`/api/org-integrations/${integration}/pins/${agent}`, {
    headers: orgOnlyHeaders(as),
  });

interface OrgPinView {
  connection_ids: string[] | null;
  allow_additional_connections: boolean;
  overrides: Array<{
    id: string;
    name: string;
    value: { connection_ids: string[]; allow_additional_connections: boolean };
    can_reset: boolean;
  }>;
  connections: Array<{ id: string; label: string; owner_name: string | null }>;
}

async function orgPinView(as: TestContext = ctx): Promise<OrgPinView> {
  const res = await getOrgPin(as);
  expect(res.status).toBe(200);
  return (await res.json()) as OrgPinView;
}

function putSpacePin(spaceId: string, connectionIds: string[], open = false) {
  return app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "PUT",
    headers: { ...inSpace(spaceId), "Content-Type": "application/json" },
    body: JSON.stringify({ connection_ids: connectionIds, allow_additional_connections: open }),
  });
}

const deleteSpacePin = (spaceId: string) =>
  app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "DELETE",
    headers: inSpace(spaceId),
  });

function putMemberPin(spaceId: string, connectionIds: string[]) {
  return app.request(`/api/me/integration-pins/${AGENT}/integrations/${INTEGRATION}`, {
    method: "PUT",
    headers: { ...inSpace(spaceId), "Content-Type": "application/json" },
    body: JSON.stringify({ connection_ids: connectionIds }),
  });
}

function putDefault(spaceId: string, connectionIds: string[], enforce: boolean) {
  return app.request(`/api/integrations/${INTEGRATION}/default`, {
    method: "PUT",
    headers: { ...inSpace(spaceId), "Content-Type": "application/json" },
    body: JSON.stringify({ connection_ids: connectionIds, enforce }),
  });
}

interface SpacePinDTO {
  agent_package_id: string;
  connection_ids: string[];
  allow_additional_connections: boolean;
  level: string;
}

async function spacePins(spaceId: string): Promise<SpacePinDTO[]> {
  const res = await app.request(`/api/integrations/${INTEGRATION}/pins`, {
    headers: inSpace(spaceId),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: SpacePinDTO[] }).data;
}

async function resolution(spaceId: string) {
  const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
    headers: inSpace(spaceId),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    integrations: Array<{
      integration_package_id: string;
      resolution: { source: string | null; resolved_connection_ids: string[] };
    }>;
  };
  return body.integrations.find((i) => i.integration_package_id === INTEGRATION)!.resolution;
}

async function memberPinCount(spaceId: string): Promise<number> {
  const rows = await db
    .select({ id: integrationPins.id })
    .from(integrationPins)
    .where(
      and(
        eq(integrationPins.spaceId, spaceId),
        eq(integrationPins.packageId, AGENT),
        isNotNull(integrationPins.userId),
      ),
    );
  return rows.length;
}

/** A member pin stored as is, bypassing the write rule (one a closed pin would refuse). */
async function seedMemberPin(spaceId: string, connectionIds: string[]): Promise<void> {
  await db.insert(integrationPins).values({
    spaceId,
    packageId: AGENT,
    integrationId: INTEGRATION,
    userId: ctx.user.id,
    connectionIds,
  });
}

function armedSchedule(spaceId: string, selection?: string[]) {
  return seedSchedule({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId,
    userId: ctx.user.id,
    enabled: true,
    nextRunAt: new Date(Date.now() + 3_600_000),
    ...(selection ? { connectionOverrides: { [INTEGRATION]: selection } } : {}),
  });
}

async function auditCount(action: string): Promise<number> {
  return (await db.select().from(auditEvents).where(eq(auditEvents.action, action))).length;
}

async function scheduleState(id: string) {
  const [row] = await db
    .select({ enabled: schedules.enabled, reason: schedules.disabledReason })
    .from(schedules)
    .where(eq(schedules.id, id));
  return row!;
}

describe("the admin pin in force", () => {
  it("is the organization's in every team space holding no pin of its own, never in a personal one", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);

    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect(await spacePins(spaceId)).toMatchObject([
        { agent_package_id: AGENT, connection_ids: [conn], level: "organization" },
      ]);
      const verdict = await resolution(spaceId);
      expect(verdict.source).toBe("admin_pin");
      expect(verdict.resolved_connection_ids).toEqual([conn]);
    }
    expect(await spacePins(personal)).toEqual([]);
    expect((await resolution(personal)).source).not.toBe("admin_pin");
  });

  it("gives way to a space's own pin, and comes back when the space deletes it", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([orgConn])).status).toBe(200);
    expect((await putSpacePin(team, [spaceConn])).status).toBe(200);

    expect(await spacePins(team)).toMatchObject([{ connection_ids: [spaceConn], level: "space" }]);
    expect((await resolution(team)).resolved_connection_ids).toEqual([spaceConn]);
    expect((await resolution(ctx.defaultSpaceId)).resolved_connection_ids).toEqual([orgConn]);

    expect((await deleteSpacePin(team)).status).toBe(200);
    expect(await spacePins(team)).toMatchObject([
      { connection_ids: [orgConn], level: "organization" },
    ]);
  });
});

describe("GET /api/org-integrations/{scope}/{name}/pins/{agentPackageId}", () => {
  it("answers the organization's pin, the spaces whose own pin replaces it, and the connections a pin may name", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await seedShares(sharedOnly, [ctx.defaultSpaceId]);
    expect((await putOrgPin([orgConn])).status).toBe(200);
    expect((await putSpacePin(team, [spaceConn], true)).status).toBe(200);

    const view = await orgPinView();
    expect(view).toMatchObject({
      connection_ids: [orgConn],
      allow_additional_connections: false,
      overrides: [
        {
          id: team,
          name: "Ventes",
          value: { connection_ids: [spaceConn], allow_additional_connections: true },
          can_reset: true,
        },
      ],
    });
    expect(view.connections.map((c) => c.id).sort()).toEqual([orgConn, spaceConn].sort());
    expect(Object.keys(view.connections[0]!).sort()).toEqual(["id", "label", "owner_name"]);
  });

  it("lists the spaces setting their own pin while the organization sets none", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);

    expect(await orgPinView()).toMatchObject({
      connection_ids: null,
      allow_additional_connections: false,
      overrides: [{ id: team, value: { connection_ids: [conn] } }],
    });
  });

  it("names only the spaces the caller sees, each resettable where it configures integrations", async () => {
    const conn = await orgConnection();
    const closed = (await seedSpace({ orgId: ctx.orgId, name: "Direction", visibility: "closed" }))
      .id;
    await seedSpaceMember({ spaceId: closed, userId: ctx.user.id, presetRole: "admin" });
    await seedSpacePackage(closed, AGENT);
    await seedSpacePackage(closed, INTEGRATION);
    for (const spaceId of [closed, team]) {
      await db.insert(integrationPins).values({
        spaceId,
        packageId: AGENT,
        integrationId: INTEGRATION,
        userId: null,
        connectionIds: [conn],
      });
    }

    const seen = async (as: TestContext) =>
      (await orgPinView(as)).overrides.map(({ id, can_reset }) => ({ id, can_reset }));
    expect(await seen(ctx)).toEqual([
      { id: closed, can_reset: true },
      { id: team, can_reset: true },
    ]);
    expect(await seen(await memberContext(ctx, "member", "viewer"))).toEqual([
      { id: team, can_reset: false },
    ]);
  });

  it("is readable with integrations:read, and 404 on a package that is not an integration", async () => {
    const viewer = await memberContext(ctx, "member", "viewer");
    expect((await getOrgPin(viewer)).status).toBe(200);
    expect((await getOrgPin(viewer, AGENT, AGENT)).status).toBe(404);
  });

  it("is 404 to a caller reading the integration in no team space, its personal one included", async () => {
    // A guest reaches no open team space by default.
    const member = await memberContext(ctx, "guest");
    const own = (await ensurePersonalSpaceFor(ctx.orgId, member.user.id)).id;
    await seedSpacePackage(own, INTEGRATION);
    expect(
      (
        await app.request(`/api/integrations/${INTEGRATION}/pins`, {
          headers: inSpace(own, member),
        })
      ).status,
    ).toBe(200);

    expect((await getOrgPin(member)).status).toBe(404);
  });

  it("is 404 for an agent the caller does not read, as for an unknown one", async () => {
    // A draft in the admin's personal space: no one else reads it (RBAC spec §3.6).
    const PRIVATE = "@orgpin/private";
    await seedPackage({ id: PRIVATE, orgId: ctx.orgId, homeSpaceId: personal, type: "agent" });
    const viewer = await memberContext(ctx, "member", "viewer");

    expect((await getOrgPin(ctx, PRIVATE)).status).toBe(200);
    await expectProblem(await getOrgPin(viewer, PRIVATE), 404, { code: "not_found" });
    await expectProblem(await getOrgPin(viewer, "@orgpin/nope"), 404, { code: "not_found" });
  });
});

describe("PUT /api/org-integrations/{scope}/{name}/pins/{agentPackageId}", () => {
  it("requires org-integrations:configure", async () => {
    const conn = await orgConnection();
    const spaceAdmin = await memberContext(ctx, "member", "admin");
    const res = await putOrgPin([conn], false, orgOnlyHeaders(spaceAdmin));
    expect(res.status).toBe(403);
  });

  it("refuses a target that is not a connection of the organization shared with every team space", async () => {
    // Shared with each team space one by one: not with every team space.
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await db
      .update(integrationConnections)
      .set({ spaceId: null })
      .where(eq(integrationConnections.id, sharedOnly));
    await seedShares(sharedOnly, [ctx.defaultSpaceId, team]);
    // Another organization's connection of this very integration.
    const foreign = await orgConnection({
      owner: await createTestContext({ orgSlug: "elsewhere" }),
    });
    const SECOND = "@orgpin/second";
    await seedConnectionTestIntegration(ctx, SECOND);
    const wrongIntegration = await orgConnection({ integrationId: SECOND });

    for (const id of [sharedOnly, foreign, wrongIntegration, crypto.randomUUID()]) {
      await expectProblem(await putOrgPin([id]), 404, { code: "not_found" });
    }
  });

  it("refuses a connection whose minting client does not reach every team space, and lists none", async () => {
    const restricted = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "primary",
      access: { spaceIds: [team] },
    });
    const everywhere = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "primary",
      access: { allTeamSpaces: true },
    });
    const narrow = await orgConnection({ clientRef: restricted });
    const wide = await orgConnection({ clientRef: everywhere });

    await expectProblem(await putOrgPin([narrow]), 404, { code: "not_found" });
    expect((await putOrgPin([wide])).status).toBe(200);
    expect((await orgPinView()).connections.map((c) => c.id)).toEqual([wide]);
  });

  it("refuses more than the cap, an open pin to none, a non-integration", async () => {
    const tooMany = Array.from({ length: MAX_CONNECTIONS_PER_INTEGRATION + 1 }, () =>
      crypto.randomUUID(),
    );
    expect((await putOrgPin(tooMany)).status).toBe(400);
    expect((await putOrgPin([], true)).status).toBe(400);
    await seedPackage({
      id: "@orgpin/skill",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      type: "skill",
    });
    const notIntegration = await app.request(`/api/org-integrations/@orgpin/skill/pins/${AGENT}`, {
      method: "PUT",
      headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [] }),
    });
    expect(notIntegration.status).toBe(404);
  });

  it("purges the member pins it masks where it is in force, and only there; audited", async () => {
    const [orgConn, mine] = [await orgConnection(), await orgConnection()];
    // The default space keeps its own open pin: the organization's is not in force there.
    expect((await putSpacePin(ctx.defaultSpaceId, [orgConn], true)).status).toBe(200);
    expect((await putMemberPin(ctx.defaultSpaceId, [mine])).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);

    const res = await putOrgPin([orgConn]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agent_package_id: AGENT,
      integration_package_id: INTEGRATION,
      connection_ids: [orgConn],
      allow_additional_connections: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(await memberPinCount(team)).toBe(0);
    expect(await memberPinCount(ctx.defaultSpaceId)).toBe(1);

    const [event] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "integration.pin.upserted"), isNull(auditEvents.spaceId)));
    expect(event).toMatchObject({
      resourceId: `${INTEGRATION}#${AGENT}`,
      before: null,
      after: {
        connectionIds: [orgConn],
        allowAdditionalConnections: false,
        memberPinsCleared: [{ spaceId: team, userId: ctx.user.id, connectionIds: [mine] }],
      },
    });
  });

  it("keeps the member pins in inheriting spaces when stored open over none or an open one", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putMemberPin(team, [mine])).status).toBe(200);

    expect((await putOrgPin([floor], true)).status).toBe(200);
    expect((await putOrgPin([floor, mine], true)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(1);
  });

  it("purges the member pins in inheriting spaces when opening a closed pin", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([floor])).status).toBe(200);
    await seedMemberPin(team, [mine]);

    expect((await putOrgPin([floor], true)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
  });

  it("refuses to open where it would come in force over an enforced default, and blocks enforcing one under it", async () => {
    const conn = await orgConnection();
    expect((await putDefault(team, [conn], true)).status).toBe(200);
    await expectProblem(await putOrgPin([conn], true), 409, {
      code: "connection_additions_conflict",
    });
    expect((await putOrgPin([conn])).status).toBe(200);

    expect((await putDefault(team, [conn], false)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    await expectProblem(await putDefault(team, [conn], true), 409, {
      code: "connection_additions_conflict",
    });
  });

  it("opens over an enforced default of a space where the agent is inactive", async () => {
    const conn = await orgConnection();
    expect((await putDefault(team, [conn], true)).status).toBe(200);
    await seedSpacePackage(team, AGENT, { enabled: false });

    expect((await putOrgPin([conn], true)).status).toBe(200);
  });

  it("is 404 on an agent the caller does not read, as on an unknown one", async () => {
    const conn = await orgConnection();
    const member = await memberContext(ctx, "member");
    const theirs = (await ensurePersonalSpaceFor(ctx.orgId, member.user.id)).id;
    const DRAFT = "@orgpin/their-draft";
    await seedPackage({ id: DRAFT, orgId: ctx.orgId, homeSpaceId: theirs, type: "agent" });

    for (const id of [DRAFT, "@orgpin/nope", INTEGRATION]) {
      const put = await app.request(`/api/org-integrations/${INTEGRATION}/pins/${id}`, {
        method: "PUT",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ connection_ids: [conn] }),
      });
      const problem = await expectProblem(put, 404, { code: "not_found" });
      expect(problem.detail).toBe(`Package '${id}' not found`);
      await expectProblem(await deleteOrgPin(id), 404, { code: "not_found" });
    }
    expect(await db.select().from(orgIntegrationPins)).toEqual([]);
  });
});

describe("DELETE /api/org-integrations/{scope}/{name}/pins/{agentPackageId}", () => {
  it("disables the schedules it leaves unnamed where it was in force, and only there; audited once", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);
    expect((await putSpacePin(ctx.defaultSpaceId, [conn])).status).toBe(200);
    const inherited = await armedSchedule(team);
    const ownPinned = await armedSchedule(ctx.defaultSpaceId);

    const res = await deleteOrgPin();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedules_disabled_count: 1 });
    expect(await scheduleState(inherited.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(ownPinned.id)).enabled).toBe(true);
    expect(await spacePins(team)).toEqual([]);
    expect(await auditCount("integration.pin.deleted")).toBe(1);

    const again = await deleteOrgPin();
    expect(await again.json()).toEqual({ schedules_disabled_count: 0 });
    expect(await auditCount("integration.pin.deleted")).toBe(1);
  });

  it("purges the member pins narrowing its floor in inheriting spaces, and disables the schedules selecting within it", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([a, b], true)).status).toBe(200);
    expect((await putMemberPin(team, [a])).status).toBe(200);
    const narrowing = await armedSchedule(team, [a]);
    const naming = await armedSchedule(team, [a, b]);

    const res = await deleteOrgPin();
    expect(await res.json()).toEqual({ schedules_disabled_count: 1 });
    expect(await memberPinCount(team)).toBe(0);
    expect(await scheduleState(narrowing.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(naming.id)).enabled).toBe(true);
  });
});

describe("a personal space", () => {
  it("keeps its member pins and schedules through an organization pin write and delete", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putMemberPin(personal, [a])).status).toBe(200);
    const schedule = await armedSchedule(personal, [a]);

    expect((await putOrgPin([a, b])).status).toBe(200);
    expect(await memberPinCount(personal)).toBe(1);
    expect((await putOrgPin([a, b], true)).status).toBe(200);
    expect(await (await deleteOrgPin()).json()).toEqual({ schedules_disabled_count: 0 });
    expect(await memberPinCount(personal)).toBe(1);
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
  });
});

describe("in a team space inheriting the organization's pin", () => {
  it("a member pin is refused under a closed pin, and accepted under an open one", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([floor])).status).toBe(200);
    await expectProblem(await putMemberPin(team, [mine]), 409, {
      code: "connection_additions_blocked",
    });

    expect((await putOrgPin([floor], true)).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);
  });

  it("a schedule write is judged under it", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);

    const governed = async (spaceId: string) =>
      (await readScheduleGovernance(spaceId, AGENT, ctx.user.id)).layers.has(INTEGRATION);
    expect(await governed(team)).toBe(true);
    expect(await governed(personal)).toBe(false);
  });

  it("its connections are locked by the admin pin, where it is in force only", async () => {
    const colleague = await memberContext(ctx, "admin");
    const conn = await orgConnection({ owner: colleague });
    expect((await putOrgPin([conn])).status).toBe(200);
    // The default space keeps a pin of its own: the organization's is not in force there.
    expect((await putSpacePin(ctx.defaultSpaceId, [])).status).toBe(200);

    const lockIn = async (spaceId: string) => {
      const res = await app.request(`/api/integrations/${INTEGRATION}/connections`, {
        headers: inSpace(spaceId),
      });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ id: string; locked_by: string }> };
      return data.find((row) => row.id === conn)?.locked_by;
    };
    expect(await lockIn(team)).toBe("admin_pin");
    expect(await lockIn(ctx.defaultSpaceId)).toBeNull();
  });

  it("is never another organization's", async () => {
    const other = await createTestContext({ orgSlug: "elsewhere" });
    await db.insert(orgIntegrationPins).values({
      orgId: ctx.orgId,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [],
    });

    expect(await adminPinsInForce(db, team)).toHaveLength(1);
    expect(await adminPinsInForce(db, other.defaultSpaceId)).toEqual([]);
  });
});

describe("a team space deleting its own pin returns to the organization's", () => {
  it("keeps the member pins and the schedules when both pins are open", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putSpacePin(team, [floor], true)).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);
    expect((await putOrgPin([floor], true)).status).toBe(200);
    const schedule = await armedSchedule(team);

    const res = await deleteSpacePin(team);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedules_disabled_count: 0 });
    expect(await memberPinCount(team)).toBe(1);
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
  });

  it("keeps the schedules the organization's pin names, both pins closed", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    expect((await putOrgPin([conn])).status).toBe(200);
    const schedule = await armedSchedule(team);

    const res = await deleteSpacePin(team);
    expect(await res.json()).toEqual({ schedules_disabled_count: 0 });
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
  });

  it("purges the member pins when the organization's pin is closed", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putSpacePin(team, [floor], true)).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);
    expect((await putOrgPin([floor])).status).toBe(200);

    expect((await deleteSpacePin(team)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
  });

  it("is refused while the organization's pin is open and the space enforces a default", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    expect((await putDefault(team, [conn], true)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);

    await expectProblem(await deleteSpacePin(team), 409, {
      code: "connection_additions_conflict",
    });
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
  });

  it("is not refused by the space's enforced default when the agent is inactive there", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    expect((await putDefault(team, [conn], true)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    await seedSpacePackage(team, AGENT, { enabled: false });

    expect((await deleteSpacePin(team)).status).toBe(200);
    expect(await spacePins(team)).toMatchObject([{ level: "organization", agent_active: false }]);
  });
});

describe("a connection an organization pin names", () => {
  it("cannot be deleted while it does", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);

    const del = () =>
      app.request(`/api/me/connections/${conn}`, { method: "DELETE", headers: authHeaders(ctx) });
    await expectProblem(await del(), 409, { code: "connection_pinned" });
    expect((await deleteOrgPin()).status).toBe(200);
    expect((await del()).status).toBe(204);
  });

  it("cannot stop being shared with every team space even while it keeps every current one", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);
    const everyTeamSpace = await teamSpaceIds(db, ctx.orgId);
    expect(everyTeamSpace).toContain(team);

    const narrow = await app.request(`/api/me/connections/${conn}/access`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ all_team_spaces: false, space_ids: everyTeamSpace }),
    });
    await expectProblem(narrow, 409, { code: "connection_pinned" });
    const [row] = await db
      .select({ allTeamSpaces: integrationConnections.allTeamSpaces })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, conn));
    expect(row!.allTeamSpaces).toBe(true);
  });

  it("keeps its minting client on the team axis even while it keeps every current team space", async () => {
    const mint = () =>
      seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: "primary",
        access: { allTeamSpaces: true },
      });
    const [pinnedClient, freeClient] = [await mint(), await mint()];
    expect((await putOrgPin([await orgConnection({ clientRef: pinnedClient })])).status).toBe(200);
    await orgConnection({ clientRef: freeClient });
    const chosen = (await teamSpaceIds(db, ctx.orgId)).filter((id) => id !== ctx.defaultSpaceId);
    expect(chosen).toContain(team);

    const narrow = (clientId: string) =>
      app.request(`/api/integrations/${INTEGRATION}/oauth-clients/${clientId}/access`, {
        method: "PUT",
        headers: { ...inSpace(ctx.defaultSpaceId), "Content-Type": "application/json" },
        body: JSON.stringify({ all_team_spaces: false, space_ids: chosen }),
      });
    await expectProblem(await narrow(pinnedClient), 409, { code: "connection_pinned" });
    expect((await narrow(freeClient)).status).toBe(200);
  });
});
