// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's admin pins (#2650): `GET`/`PUT`/`DELETE /api/org-integrations/{scope}/{name}/pins…`.
 * The admin pin in force in a team space is its own, else the organization's; a personal space
 * inherits none (`services/admin-pins-in-force.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  integrationPins,
  schedules,
  spaces,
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
import { seedPackage, seedSchedule, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { ensurePersonalSpaceFor } from "../../../src/services/spaces.ts";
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

/** A connection of the organization shared with every team space: what an org pin may name. */
async function orgConnection(): Promise<string> {
  const id = await seedIntegrationConnection(ctx, INTEGRATION);
  await db
    .update(integrationConnections)
    .set({ spaceId: null, allTeamSpaces: true })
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

const deleteOrgPin = () =>
  app.request(ORG_PIN_PATH, { method: "DELETE", headers: orgOnlyHeaders(ctx) });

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
    .where(and(eq(integrationPins.spaceId, spaceId), eq(integrationPins.packageId, AGENT)));
  return rows.length;
}

const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

function armedSchedule(spaceId: string) {
  return seedSchedule({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId,
    userId: ctx.user.id,
    enabled: true,
    nextRunAt: new Date(Date.now() + 3_600_000),
  });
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

describe("GET /api/org-integrations/{scope}/{name}/pins", () => {
  it("lists each pin with the spaces whose own pin replaces it, and the connections a pin may name", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await seedShares(sharedOnly, [ctx.defaultSpaceId]);
    expect((await putOrgPin([orgConn])).status).toBe(200);
    expect((await putSpacePin(team, [spaceConn], true)).status).toBe(200);

    const res = await app.request(`/api/org-integrations/${INTEGRATION}/pins`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pins: Array<{ agent_package_id: string; overrides: unknown[] }>;
      connections: Array<{ id: string }>;
    };
    expect(body.pins).toMatchObject([
      {
        agent_package_id: AGENT,
        connection_ids: [orgConn],
        overrides: [
          {
            id: team,
            name: "Ventes",
            connection_ids: [spaceConn],
            allow_additional_connections: true,
            can_reset: true,
          },
        ],
      },
    ]);
    expect(body.connections.map((c) => c.id).sort()).toEqual([orgConn, spaceConn].sort());
  });

  it("is readable with integrations:read, and 404 on a package that is not an integration", async () => {
    const viewer = await memberContext(ctx, "member", "viewer");
    const read = (path: string) => app.request(path, { headers: orgOnlyHeaders(viewer) });
    expect((await read(`/api/org-integrations/${INTEGRATION}/pins`)).status).toBe(200);
    expect((await read(`/api/org-integrations/${AGENT}/pins`)).status).toBe(404);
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

    const res = await app.request(`/api/org-integrations/${INTEGRATION}/pins`, {
      headers: orgOnlyHeaders(member),
    });
    expect(res.status).toBe(404);
  });

  it("lists only the pins of the agents the caller reads", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);
    // A draft in the admin's personal space: no one else reads it (RBAC spec §3.6).
    const PRIVATE = "@orgpin/private";
    await seedPackage({ id: PRIVATE, orgId: ctx.orgId, homeSpaceId: personal, type: "agent" });
    const privatePin = await app.request(`/api/org-integrations/${INTEGRATION}/pins/${PRIVATE}`, {
      method: "PUT",
      headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [conn] }),
    });
    expect(privatePin.status).toBe(200);
    const pinnedAgents = async (as: TestContext) => {
      const res = await app.request(`/api/org-integrations/${INTEGRATION}/pins`, {
        headers: orgOnlyHeaders(as),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        pins: Array<{ agent_package_id: string }>;
        connections: Array<{ id: string }>;
      };
      expect(body.connections.map((c) => c.id)).toEqual([conn]);
      return body.pins.map((pin) => pin.agent_package_id);
    };

    expect(await pinnedAgents(ctx)).toEqual([AGENT, PRIVATE]);
    expect(await pinnedAgents(await memberContext(ctx, "member", "viewer"))).toEqual([AGENT]);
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
    const other = await createTestContext({ orgSlug: "elsewhere" });
    await seedConnectionTestIntegration(other, "@elsewhere/svc");
    const foreign = await seedIntegrationConnection(other, "@elsewhere/svc");
    await db
      .update(integrationConnections)
      .set({ spaceId: null, allTeamSpaces: true })
      .where(eq(integrationConnections.id, foreign));
    const SECOND = "@orgpin/second";
    await seedConnectionTestIntegration(ctx, SECOND);
    const wrongIntegration = await seedIntegrationConnection(ctx, SECOND);
    await db
      .update(integrationConnections)
      .set({ spaceId: null, allTeamSpaces: true })
      .where(eq(integrationConnections.id, wrongIntegration));

    for (const id of [sharedOnly, foreign, wrongIntegration, crypto.randomUUID()]) {
      const res = await putOrgPin([id]);
      expect(res.status).toBe(404);
      expect(await codeOf(res)).toBe("not_found");
    }
  });

  it("refuses more than the cap, an open pin to none, an unknown agent, a non-integration", async () => {
    const tooMany = Array.from({ length: MAX_CONNECTIONS_PER_INTEGRATION + 1 }, () =>
      crypto.randomUUID(),
    );
    expect((await putOrgPin(tooMany)).status).toBe(400);
    expect((await putOrgPin([], true)).status).toBe(400);
    const unknownAgent = await app.request(
      `/api/org-integrations/${INTEGRATION}/pins/@orgpin/nope`,
      {
        method: "PUT",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ connection_ids: [] }),
      },
    );
    expect(unknownAgent.status).toBe(404);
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

  it("purges the member pins it masks where it is in force, and only there; audited at the organization level", async () => {
    const [orgConn, mine] = [await orgConnection(), await orgConnection()];
    // The default space keeps its own open pin: the organization's is not in force there.
    expect((await putSpacePin(ctx.defaultSpaceId, [orgConn], true)).status).toBe(200);
    expect((await putMemberPin(ctx.defaultSpaceId, [mine])).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);

    const res = await putOrgPin([orgConn]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      agent_package_id: AGENT,
      connection_ids: [orgConn],
      allow_additional_connections: false,
      member_pins_cleared: 1,
    });
    expect(await memberPinCount(team)).toBe(0);
    // The default space: its admin pin and the member pin under it.
    expect(await memberPinCount(ctx.defaultSpaceId)).toBe(2);

    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.pin.upserted"));
    const orgEvent = events.find(
      (event) => (event.after as Record<string, unknown> | null)?.level === "organization",
    );
    expect(orgEvent).toMatchObject({
      resourceId: `${INTEGRATION}#${AGENT}`,
      after: {
        level: "organization",
        connectionIds: [orgConn],
        allowAdditionalConnections: false,
        memberPinsCleared: [{ spaceId: team, userId: ctx.user.id, connectionIds: [mine] }],
      },
    });
  });

  it("refuses to open where it would come in force over an enforced default, and blocks enforcing one under it", async () => {
    const conn = await orgConnection();
    expect((await putDefault(team, [conn], true)).status).toBe(200);
    const open = await putOrgPin([conn], true);
    expect(open.status).toBe(409);
    expect(await codeOf(open)).toBe("connection_additions_conflict");
    expect((await putOrgPin([conn])).status).toBe(200);

    expect((await putDefault(team, [conn], false)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    const enforce = await putDefault(team, [conn], true);
    expect(enforce.status).toBe(409);
    expect(await codeOf(enforce)).toBe("connection_additions_conflict");
  });
});

describe("DELETE /api/org-integrations/{scope}/{name}/pins/{agentPackageId}", () => {
  it("disables the schedules it leaves unnamed where it was in force, and only there", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);
    expect((await putSpacePin(ctx.defaultSpaceId, [conn])).status).toBe(200);
    const inherited = await armedSchedule(team);
    const ownPinned = await armedSchedule(ctx.defaultSpaceId);

    const res = await deleteOrgPin();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ member_pins_cleared: 0, schedules_disabled_count: 1 });
    expect(await scheduleState(inherited.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(ownPinned.id)).enabled).toBe(true);
    expect(await spacePins(team)).toEqual([]);

    const again = await deleteOrgPin();
    expect(await again.json()).toEqual({ member_pins_cleared: 0, schedules_disabled_count: 0 });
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

    const res = await deleteSpacePin(team);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("connection_additions_conflict");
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
  it("cannot be deleted, nor stop being shared with every team space", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);

    const del = await app.request(`/api/me/connections/${conn}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(409);
    expect(await codeOf(del)).toBe("connection_pinned");

    const narrow = await app.request(`/api/me/connections/${conn}/access`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ all_team_spaces: false, space_ids: [] }),
    });
    expect(narrow.status).toBe(409);
    expect(await codeOf(narrow)).toBe("connection_pinned");

    expect((await deleteOrgPin()).status).toBe(200);
    const freed = await app.request(`/api/me/connections/${conn}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(freed.status).toBe(204);
  });

  it("cannot stop being shared with every team space even while it keeps every current one", async () => {
    const conn = await orgConnection();
    expect((await putOrgPin([conn])).status).toBe(200);
    const teamSpaceIds = (
      await db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, ctx.orgId), isNull(spaces.ownerUserId)))
    )
      .map((space) => space.id)
      .sort();
    expect(teamSpaceIds).toContain(team);

    const narrow = await app.request(`/api/me/connections/${conn}/access`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ all_team_spaces: false, space_ids: teamSpaceIds }),
    });
    expect(narrow.status).toBe(409);
    expect(await codeOf(narrow)).toBe("connection_pinned");
    const [row] = await db
      .select({ allTeamSpaces: integrationConnections.allTeamSpaces })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, conn));
    expect(row!.allTeamSpaces).toBe(true);
  });
});
