// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's default connection set (#2650): `GET`/`PUT`/`DELETE
 * /api/org-integrations/{scope}/{name}/default`, and the resets of team spaces to it and to the
 * organization's admin pin (`POST …/default/reset`, `POST …/pins/{agentPackageId}/reset`). The
 * default in force in a team space is its own, else the organization's; a personal space inherits
 * none (`services/defaults-in-force.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  integrationOrgDefaults,
  integrationPins,
  orgIntegrationDefaults,
  orgIntegrationPins,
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
import {
  seedApiKey,
  seedOAuthClient,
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
import {
  convertPersonalSpaceToTeam,
  ensurePersonalSpaceFor,
} from "../../../src/services/spaces.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import {
  getApiKeyAllowedScopes,
  orgPermissions,
  presetPermissions,
} from "../../../src/lib/permissions.ts";
import { teamSpaceIds } from "../../../src/services/admin-pins-in-force.ts";
import { defaultsInForce } from "../../../src/services/defaults-in-force.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";

const app = getTestApp();

const AGENT = "@orgdef/agent";
const INTEGRATION = "@orgdef/svc";
const ORG_DEFAULT_PATH = `/api/org-integrations/${INTEGRATION}/default`;

let ctx: TestContext;
/** A second team space running the agent, holding no default of its own unless a test writes one. */
let team: string;
let personal: string;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "orgdef" });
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
      display_name: "Org default agent",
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

/** A connection of `owner`'s organization shared with every team space: what an org default may name. */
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

const json = (headers: Record<string, string>) => ({
  ...headers,
  "Content-Type": "application/json",
});

function putOrgDefault(
  connectionIds: string[],
  enforce: boolean,
  headers: Record<string, string> = orgOnlyHeaders(ctx),
) {
  return app.request(ORG_DEFAULT_PATH, {
    method: "PUT",
    headers: json(headers),
    body: JSON.stringify({ connection_ids: connectionIds, enforce }),
  });
}

const deleteOrgDefault = () =>
  app.request(ORG_DEFAULT_PATH, { method: "DELETE", headers: orgOnlyHeaders(ctx) });

interface OrgDefaultView {
  connection_ids: string[] | null;
  enforce: boolean;
  overrides: Array<{
    id: string;
    name: string;
    value: { connection_ids: string[]; enforce: boolean };
    can_reset: boolean;
  }>;
  connections: Array<{ id: string; label: string; owner_name: string | null }>;
}

async function orgDefaultView(as: TestContext = ctx): Promise<OrgDefaultView> {
  const res = await app.request(ORG_DEFAULT_PATH, { headers: orgOnlyHeaders(as) });
  expect(res.status).toBe(200);
  return (await res.json()) as OrgDefaultView;
}

const PIN_RESET_PATH = `/api/org-integrations/${INTEGRATION}/pins/${AGENT}/reset`;

function reset(path: string, spaceIds: string[], headers: Record<string, string>) {
  return app.request(path, {
    method: "POST",
    headers: json(headers),
    body: JSON.stringify({ space_ids: spaceIds }),
  });
}

const resetDefault = (spaceIds: string[], as: TestContext = ctx) =>
  reset(`${ORG_DEFAULT_PATH}/reset`, spaceIds, orgOnlyHeaders(as));

const resetPin = (spaceIds: string[], as: TestContext = ctx) =>
  reset(PIN_RESET_PATH, spaceIds, orgOnlyHeaders(as));

function putSpaceDefault(spaceId: string, connectionIds: string[], enforce: boolean) {
  return app.request(`/api/integrations/${INTEGRATION}/default`, {
    method: "PUT",
    headers: json(inSpace(spaceId)),
    body: JSON.stringify({ connection_ids: connectionIds, enforce }),
  });
}

const deleteSpaceDefault = (spaceId: string) =>
  app.request(`/api/integrations/${INTEGRATION}/default`, {
    method: "DELETE",
    headers: inSpace(spaceId),
  });

async function spaceDefault(spaceId: string) {
  const res = await app.request(`/api/integrations/${INTEGRATION}/default`, {
    headers: inSpace(spaceId),
  });
  if (res.status === 204) return null;
  expect(res.status).toBe(200);
  return (await res.json()) as { connection_ids: string[]; enforce: boolean; level: string };
}

function putOrgPin(connectionIds: string[], open: boolean) {
  return app.request(`/api/org-integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "PUT",
    headers: json(orgOnlyHeaders(ctx)),
    body: JSON.stringify({ connection_ids: connectionIds, allow_additional_connections: open }),
  });
}

function putSpacePin(spaceId: string, connectionIds: string[], open = false) {
  return app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "PUT",
    headers: json(inSpace(spaceId)),
    body: JSON.stringify({ connection_ids: connectionIds, allow_additional_connections: open }),
  });
}

async function spacePins(spaceId: string) {
  const res = await app.request(`/api/integrations/${INTEGRATION}/pins`, {
    headers: inSpace(spaceId),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Array<{ connection_ids: string[]; level: string }> }).data;
}

function putMemberPin(spaceId: string, connectionIds: string[]) {
  return app.request(`/api/me/integration-pins/${AGENT}/integrations/${INTEGRATION}`, {
    method: "PUT",
    headers: json(inSpace(spaceId)),
    body: JSON.stringify({ connection_ids: connectionIds }),
  });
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

async function resolution(spaceId: string) {
  const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
    headers: inSpace(spaceId),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    integrations: Array<{
      integration_package_id: string;
      resolution: {
        source: string | null;
        resolved_connection_ids: string[];
        org_default_connection_ids: string[] | null;
        org_default_enforced: boolean;
      };
    }>;
  };
  return body.integrations.find((i) => i.integration_package_id === INTEGRATION)!.resolution;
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

async function scheduleState(id: string) {
  const [row] = await db
    .select({ enabled: schedules.enabled, reason: schedules.disabledReason })
    .from(schedules)
    .where(eq(schedules.id, id));
  return row!;
}

const auditsOf = (action: string) =>
  db.select().from(auditEvents).where(eq(auditEvents.action, action)).orderBy(auditEvents.id);

/** A default of the personal space's own, stored as its door would (no connection reaches it here). */
const personalDefault = (connectionId: string) =>
  db.insert(integrationOrgDefaults).values({
    spaceId: personal,
    integrationId: INTEGRATION,
    connectionIds: [connectionId],
  });

async function ownDefaultSpaces(): Promise<string[]> {
  const rows = await db
    .select({ spaceId: integrationOrgDefaults.spaceId })
    .from(integrationOrgDefaults)
    .where(eq(integrationOrgDefaults.integrationId, INTEGRATION));
  return rows.map((row) => row.spaceId).sort();
}

describe("the default in force", () => {
  it("is the organization's in every team space holding none of its own, never in a personal one", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], false)).status).toBe(200);

    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect(await spaceDefault(spaceId)).toMatchObject({
        connection_ids: [conn],
        enforce: false,
        level: "organization",
      });
      const verdict = await resolution(spaceId);
      expect(verdict.source).toBe("org_default");
      expect(verdict.resolved_connection_ids).toEqual([conn]);
      expect(verdict.org_default_connection_ids).toEqual([conn]);
    }
    expect(await spaceDefault(personal)).toBeNull();
    expect((await resolution(personal)).source).not.toBe("org_default");
  });

  it("gives way to a space's own default, and comes back when the space deletes it", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    expect((await putOrgDefault([orgConn], false)).status).toBe(200);
    expect((await putSpaceDefault(team, [spaceConn], false)).status).toBe(200);

    expect(await spaceDefault(team)).toMatchObject({ connection_ids: [spaceConn], level: "space" });
    expect((await resolution(team)).resolved_connection_ids).toEqual([spaceConn]);
    expect((await resolution(ctx.defaultSpaceId)).resolved_connection_ids).toEqual([orgConn]);

    expect((await deleteSpaceDefault(team)).status).toBe(200);
    expect(await spaceDefault(team)).toMatchObject({
      connection_ids: [orgConn],
      level: "organization",
    });
  });

  it("governs a schedule write in a team space, not in a personal one", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], true)).status).toBe(200);

    const governed = async (spaceId: string) =>
      (await readScheduleGovernance(spaceId, AGENT, ctx.user.id)).layers.has(INTEGRATION);
    expect(await governed(team)).toBe(true);
    expect(await governed(personal)).toBe(false);
  });

  it("keeps naming a team space's schedules when another layer goes, never a personal space's", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], false)).status).toBe(200);
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    await db.insert(integrationPins).values({
      spaceId: personal,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [conn],
    });
    const [inTeam, inPersonal] = [await armedSchedule(team), await armedSchedule(personal)];

    const deletePin = (spaceId: string) =>
      app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
        method: "DELETE",
        headers: inSpace(spaceId),
      });
    expect((await deletePin(team)).status).toBe(200);
    expect((await deletePin(personal)).status).toBe(200);
    expect((await scheduleState(inTeam.id)).enabled).toBe(true);
    expect(await scheduleState(inPersonal.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
  });

  it("locks its connections where it is in force only", async () => {
    const colleague = await memberContext(ctx, "admin");
    const conn = await orgConnection({ owner: colleague });
    const other = await orgConnection({ owner: colleague });
    expect((await putOrgDefault([conn], false)).status).toBe(200);
    expect((await putSpaceDefault(ctx.defaultSpaceId, [other], false)).status).toBe(200);

    const lockIn = async (spaceId: string) => {
      const res = await app.request(`/api/integrations/${INTEGRATION}/connections`, {
        headers: inSpace(spaceId),
      });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ id: string; locked_by: string }> };
      return data.find((row) => row.id === conn)?.locked_by;
    };
    expect(await lockIn(team)).toBe("org_default");
    expect(await lockIn(ctx.defaultSpaceId)).toBeNull();
  });

  it("is never another organization's", async () => {
    const other = await createTestContext({ orgSlug: "elsewhere" });
    await db.insert(orgIntegrationDefaults).values({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      connectionIds: [crypto.randomUUID()],
    });

    expect(await defaultsInForce(db, team)).toHaveLength(1);
    expect(await defaultsInForce(db, other.defaultSpaceId)).toEqual([]);
    const res = await app.request(ORG_DEFAULT_PATH, { headers: orgOnlyHeaders(other) });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/org-integrations/{scope}/{name}/default", () => {
  it("answers the organization's default, the spaces overriding it, and the connections it may name", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await seedShares(sharedOnly, [ctx.defaultSpaceId]);
    expect((await putOrgDefault([orgConn], true)).status).toBe(200);
    expect((await putSpaceDefault(team, [spaceConn], false)).status).toBe(200);

    const view = await orgDefaultView();
    expect(view).toMatchObject({
      connection_ids: [orgConn],
      enforce: true,
      overrides: [
        {
          id: team,
          name: "Ventes",
          value: { connection_ids: [spaceConn], enforce: false },
          can_reset: true,
        },
      ],
    });
    expect(view.connections.map((c) => c.id).sort()).toEqual([orgConn, spaceConn].sort());
  });

  it("answers null when the organization sets none, and lists no personal space", async () => {
    await personalDefault(await orgConnection());
    expect(await orgDefaultView()).toMatchObject({
      connection_ids: null,
      enforce: false,
      overrides: [],
    });
  });

  it("is readable with integrations:read, resettable only where the caller configures", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    const viewer = await memberContext(ctx, "member", "viewer");
    expect((await orgDefaultView(viewer)).overrides).toMatchObject([
      { id: team, can_reset: false },
    ]);
  });
});

describe("PUT /api/org-integrations/{scope}/{name}/default", () => {
  it("requires org-integrations:configure", async () => {
    const conn = await orgConnection();
    const spaceAdmin = await memberContext(ctx, "member", "admin");
    expect((await putOrgDefault([conn], false, orgOnlyHeaders(spaceAdmin))).status).toBe(403);
  });

  it("refuses a target that is not a connection of the organization shared with every team space", async () => {
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await db
      .update(integrationConnections)
      .set({ spaceId: null })
      .where(eq(integrationConnections.id, sharedOnly));
    await seedShares(sharedOnly, [ctx.defaultSpaceId, team]);
    const foreign = await orgConnection({
      owner: await createTestContext({ orgSlug: "elsewhere" }),
    });
    const restricted = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "primary",
      access: { spaceIds: [team] },
    });
    const narrow = await orgConnection({ clientRef: restricted });

    for (const id of [sharedOnly, foreign, narrow, crypto.randomUUID()]) {
      await expectProblem(await putOrgDefault([id], false), 404, { code: "not_found" });
    }
    expect((await putOrgDefault([], false)).status).toBe(400);
    expect(await db.select().from(orgIntegrationDefaults)).toEqual([]);
  });

  it("answers the stored default; audited at the organization's level", async () => {
    const conn = await orgConnection();
    const res = await putOrgDefault([conn], true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      integration_package_id: INTEGRATION,
      connection_ids: [conn],
      enforce: true,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      schedules_disabled_count: 0,
    });
    const [event] = await auditsOf("integration.org_default.upserted");
    expect(event).toMatchObject({
      spaceId: null,
      resourceId: INTEGRATION,
      before: null,
      after: { connectionIds: [conn], enforce: true, memberPinsCleared: [] },
    });
  });

  it("enforced, purges the member pins where it comes in force, and only there", async () => {
    const [orgConn, mine] = [await orgConnection(), await orgConnection()];
    // The default space keeps its own soft default: the organization's is not in force there.
    expect((await putSpaceDefault(ctx.defaultSpaceId, [orgConn], false)).status).toBe(200);
    for (const spaceId of [ctx.defaultSpaceId, team, personal]) {
      expect((await putMemberPin(spaceId, [mine])).status).toBe(200);
    }

    expect((await putOrgDefault([orgConn], true)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
    expect(await memberPinCount(ctx.defaultSpaceId)).toBe(1);
    expect(await memberPinCount(personal)).toBe(1);
    const event = (await auditsOf("integration.org_default.upserted")).at(-1);
    expect(event!.spaceId).toBeNull();
    expect(event!.after).toMatchObject({
      memberPinsCleared: [{ spaceId: team, userId: ctx.user.id, connectionIds: [mine] }],
    });
  });

  it("soft over none keeps the member pins", async () => {
    const [orgConn, mine] = [await orgConnection(), await orgConnection()];
    expect((await putMemberPin(team, [mine])).status).toBe(200);
    expect((await putOrgDefault([orgConn], false)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(1);
  });

  it("written back soft, disables the schedules narrowing its floor where it was in force", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putOrgDefault([a, b], true)).status).toBe(200);
    const narrowing = await armedSchedule(team, [a]);
    const naming = await armedSchedule(team, [a, b]);
    const personalNarrowing = await armedSchedule(personal, [a]);

    const res = await putOrgDefault([a, b], false);
    expect(
      ((await res.json()) as { schedules_disabled_count: number }).schedules_disabled_count,
    ).toBe(1);
    expect(await scheduleState(narrowing.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(naming.id)).enabled).toBe(true);
    expect((await scheduleState(personalNarrowing.id)).enabled).toBe(true);
  });

  it("enforced, is refused while an admin pin in force where it comes in force is open, the space's or the organization's", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn], true)).status).toBe(200);
    await expectProblem(await putOrgDefault([conn], true), 409, {
      code: "connection_additions_conflict",
    });
    expect((await putOrgDefault([conn], false)).status).toBe(200);

    expect((await putSpacePin(team, [conn], false)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    await expectProblem(await putOrgDefault([conn], true), 409, {
      code: "connection_additions_conflict",
    });
  });

  it("enforced, names the first conflicting space and its agents active there", async () => {
    const conn = await orgConnection();
    const inactive = (await seedSpace({ orgId: ctx.orgId, name: "Achats" })).id;
    await seedSpacePackage(inactive, AGENT, { enabled: false });
    // In force in every team space, the agent active in two of them only.
    expect((await putOrgPin([conn], true)).status).toBe(200);
    const [first] = [ctx.defaultSpaceId, team].sort();

    const problem = await expectProblem(await putOrgDefault([conn], true), 409, {
      code: "connection_additions_conflict",
    });
    expect(problem.detail).toContain(`in space '${first}' while the admin pin of '${AGENT}' lets`);

    await db.delete(orgIntegrationPins);
    await seedSpacePackage(inactive, INTEGRATION);
    await db.insert(integrationPins).values({
      spaceId: inactive,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [conn],
      allowAdditionalConnections: true,
    });
    expect((await putOrgDefault([conn], true)).status).toBe(200);
  });

  it("enforced, is not refused by an open pin of a space keeping its own default", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putSpacePin(team, [conn], true)).status).toBe(200);
    // The default space, inheriting, runs the agent with no open pin.
    expect((await putOrgDefault([conn], true)).status).toBe(200);
  });

  it("enforced, refuses an admin pin opening where it is in force, the space's or the organization's", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], true)).status).toBe(200);
    await expectProblem(await putSpacePin(team, [conn], true), 409, {
      code: "connection_additions_conflict",
    });
    await expectProblem(await putOrgPin([conn], true), 409, {
      code: "connection_additions_conflict",
    });
    await expectProblem(await putMemberPin(team, [conn]), 409, {
      code: "connection_additions_blocked",
    });
  });
});

describe("DELETE /api/org-integrations/{scope}/{name}/default", () => {
  it("disables the schedules it leaves unnamed where it was in force, and only there; audited once", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], false)).status).toBe(200);
    expect((await putSpaceDefault(ctx.defaultSpaceId, [conn], false)).status).toBe(200);
    const inherited = await armedSchedule(team);
    const ownDefault = await armedSchedule(ctx.defaultSpaceId);

    const res = await deleteOrgDefault();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedules_disabled_count: 1 });
    expect(await scheduleState(inherited.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(ownDefault.id)).enabled).toBe(true);
    expect(await spaceDefault(team)).toBeNull();
    expect(await auditsOf("integration.org_default.deleted")).toHaveLength(1);

    expect(await (await deleteOrgDefault()).json()).toEqual({ schedules_disabled_count: 0 });
    expect(await auditsOf("integration.org_default.deleted")).toHaveLength(1);
  });

  it("enforced, purges the member pins and disables the schedules narrowing its floor", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putOrgDefault([a, b], true)).status).toBe(200);
    await db.insert(integrationPins).values({
      spaceId: team,
      packageId: AGENT,
      integrationId: INTEGRATION,
      userId: ctx.user.id,
      connectionIds: [a],
    });
    const narrowing = await armedSchedule(team, [a]);
    const naming = await armedSchedule(team, [a, b]);

    expect(await (await deleteOrgDefault()).json()).toEqual({ schedules_disabled_count: 1 });
    expect(await memberPinCount(team)).toBe(0);
    expect((await scheduleState(narrowing.id)).enabled).toBe(false);
    expect((await scheduleState(naming.id)).enabled).toBe(true);
  });
});

describe("a team space deleting its own default returns to the organization's", () => {
  it("keeps the schedules the organization's default names", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putOrgDefault([conn], false)).status).toBe(200);
    const schedule = await armedSchedule(team);

    expect(await (await deleteSpaceDefault(team)).json()).toEqual({ schedules_disabled_count: 0 });
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
  });

  it("purges the member pins when the organization's default is enforced", async () => {
    const [conn, mine] = [await orgConnection(), await orgConnection()];
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);
    expect((await putOrgDefault([conn], true)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(1);

    expect((await deleteSpaceDefault(team)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
  });

  it("disables the schedules narrowing its own enforced floor under the organization's soft default", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putSpaceDefault(team, [a, b], true)).status).toBe(200);
    expect((await putOrgDefault([a, b], false)).status).toBe(200);
    const narrowing = await armedSchedule(team, [a]);

    expect(await (await deleteSpaceDefault(team)).json()).toEqual({ schedules_disabled_count: 1 });
    expect((await scheduleState(narrowing.id)).enabled).toBe(false);
  });

  it("is refused while the organization's default is enforced and an admin pin in force is open", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putSpacePin(team, [conn], true)).status).toBe(200);
    expect((await putOrgDefault([conn], true)).status).toBe(200);

    await expectProblem(await deleteSpaceDefault(team), 409, {
      code: "connection_additions_conflict",
    });
    expect(await spaceDefault(team)).toMatchObject({ level: "space" });
  });
});

describe("a space default written in a team space inheriting the organization's", () => {
  it("is judged against the organization's default in force before it", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putOrgDefault([a, b], true)).status).toBe(200);
    const narrowing = await armedSchedule(team, [a]);

    // Enforced (in force) to soft (own): the floor the organization's imposed is removed here.
    const res = await putSpaceDefault(team, [a, b], false);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ level: "space", schedules_disabled_count: 1 });
    expect((await scheduleState(narrowing.id)).enabled).toBe(false);
    const event = (await auditsOf("integration.org_default.upserted")).at(-1);
    expect(event).toMatchObject({ spaceId: team, before: null });
  });
});

describe("a connection an organization default names", () => {
  it("cannot be deleted while it does", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], false)).status).toBe(200);

    const del = () =>
      app.request(`/api/me/connections/${conn}`, { method: "DELETE", headers: authHeaders(ctx) });
    await expectProblem(await del(), 409, { code: "connection_pinned" });
    expect((await deleteOrgDefault()).status).toBe(200);
    expect((await del()).status).toBe(204);
  });

  it("cannot stop being shared with every team space even while it keeps every current one", async () => {
    const conn = await orgConnection();
    expect((await putOrgDefault([conn], false)).status).toBe(200);
    const everyTeamSpace = await teamSpaceIds(db, ctx.orgId);

    const narrow = await app.request(`/api/me/connections/${conn}/access`, {
      method: "PUT",
      headers: json(authHeaders(ctx)),
      body: JSON.stringify({ all_team_spaces: false, space_ids: everyTeamSpace }),
    });
    await expectProblem(narrow, 409, { code: "connection_pinned" });
  });

  it("keeps its minting client on the team axis even while it keeps every current team space", async () => {
    const mint = () =>
      seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: "primary",
        access: { allTeamSpaces: true },
      });
    const [namedClient, freeClient] = [await mint(), await mint()];
    expect(
      (await putOrgDefault([await orgConnection({ clientRef: namedClient })], false)).status,
    ).toBe(200);
    await orgConnection({ clientRef: freeClient });
    const chosen = (await teamSpaceIds(db, ctx.orgId)).filter((id) => id !== ctx.defaultSpaceId);

    const narrow = (clientId: string) =>
      app.request(`/api/integrations/${INTEGRATION}/oauth-clients/${clientId}/access`, {
        method: "PUT",
        headers: json(inSpace(ctx.defaultSpaceId)),
        body: JSON.stringify({ all_team_spaces: false, space_ids: chosen }),
      });
    await expectProblem(await narrow(namedClient), 409, { code: "connection_pinned" });
    expect((await narrow(freeClient)).status).toBe(200);
  });
});

describe("POST /api/org-integrations/{scope}/{name}/default/reset", () => {
  it("returns each named space to the organization's default; one audit per space", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    expect((await putOrgDefault([orgConn], false)).status).toBe(200);
    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect((await putSpaceDefault(spaceId, [spaceConn], false)).status).toBe(200);
    }

    const res = await resetDefault([team, ctx.defaultSpaceId]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as OrgDefaultView).overrides).toEqual([]);
    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect(await spaceDefault(spaceId)).toMatchObject({ level: "organization" });
    }
    const events = await auditsOf("integration.org_default.deleted");
    expect(events.map((event) => event.spaceId).sort()).toEqual([ctx.defaultSpaceId, team].sort());
    expect(events[0]).toMatchObject({
      resourceId: INTEGRATION,
      before: { connectionIds: [spaceConn], enforce: false },
    });
  });

  it("leaves a named space holding no default of its own as is, auditing nothing there", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);

    expect((await resetDefault([team, ctx.defaultSpaceId])).status).toBe(200);
    expect(await ownDefaultSpaces()).toEqual([]);
    expect((await auditsOf("integration.org_default.deleted")).map((e) => e.spaceId)).toEqual([
      team,
    ]);
  });

  it("applies the transition: an enforced organization default purges the member pins there", async () => {
    const [conn, mine] = [await orgConnection(), await orgConnection()];
    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putMemberPin(team, [mine])).status).toBe(200);
    expect((await putOrgDefault([conn], true)).status).toBe(200);

    expect((await resetDefault([team])).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
    expect((await resolution(team)).org_default_enforced).toBe(true);
  });

  it("disables the schedules narrowing the space's enforced floor under a soft organization default", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putSpaceDefault(team, [a, b], true)).status).toBe(200);
    expect((await putOrgDefault([a, b], false)).status).toBe(200);
    const narrowing = await armedSchedule(team, [a]);

    const res = await resetDefault([team]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ schedules_disabled_count: 1 });
    expect(await scheduleState(narrowing.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    const [event] = await auditsOf("integration.org_default.deleted");
    expect(event!.after).toMatchObject({ disabledScheduleIds: [narrowing.id] });
  });

  it("is refused whole, nothing written, on a space the caller does not see", async () => {
    const conn = await orgConnection();
    const hidden = (await seedSpace({ orgId: ctx.orgId, name: "Direction", visibility: "private" }))
      .id;
    await seedSpacePackage(hidden, INTEGRATION);
    for (const spaceId of [ctx.defaultSpaceId, hidden]) {
      expect((await putSpaceDefault(spaceId, [conn], false)).status).toBe(200);
    }
    await personalDefault(conn);
    const member = await memberContext(ctx, "member", "admin");

    for (const unseen of [hidden, personal, "spc_nope"]) {
      const res = await resetDefault([ctx.defaultSpaceId, unseen], member);
      await expectProblem(res, 404, { code: "not_found" });
    }
    expect(await ownDefaultSpaces()).toEqual([ctx.defaultSpaceId, hidden, personal].sort());
    expect(await auditsOf("integration.org_default.deleted")).toEqual([]);
  });

  it("is refused whole, nothing written, on a space where the caller does not configure integrations", async () => {
    const conn = await orgConnection();
    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect((await putSpaceDefault(spaceId, [conn], false)).status).toBe(200);
    }
    const member = await memberContext(ctx, "member", "viewer");
    await seedSpaceMember({ spaceId: team, userId: member.user.id, presetRole: "admin" });

    expect((await orgDefaultView(member)).overrides.map((o) => [o.id, o.can_reset])).toEqual(
      expect.arrayContaining([
        [team, true],
        [ctx.defaultSpaceId, false],
      ]),
    );
    expect(await expectProblem(await resetDefault([team, ctx.defaultSpaceId], member), 403));
    expect(await ownDefaultSpaces()).toEqual([ctx.defaultSpaceId, team].sort());
    expect((await resetDefault([team], member)).status).toBe(200);
    expect(await ownDefaultSpaces()).toEqual([ctx.defaultSpaceId]);
  });

  it("is refused whole when returning one space conflicts with an open admin pin there", async () => {
    const conn = await orgConnection();
    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect((await putSpaceDefault(spaceId, [conn], false)).status).toBe(200);
    }
    expect((await putSpacePin(team, [conn], true)).status).toBe(200);
    // Written directly: a write through the door would be refused for the open pin's space.
    await db.insert(orgIntegrationDefaults).values({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      connectionIds: [conn],
      enforce: true,
    });

    await expectProblem(await resetDefault([ctx.defaultSpaceId, team]), 409, {
      code: "connection_additions_conflict",
    });
    expect(await ownDefaultSpaces()).toEqual([ctx.defaultSpaceId, team].sort());
  });

  it("refuses an empty or repeated space list", async () => {
    expect((await resetDefault([])).status).toBe(400);
    expect((await resetDefault([team, team])).status).toBe(400);
  });
});

describe("POST /api/org-integrations/{scope}/{name}/pins/{agentPackageId}/reset", () => {
  it("returns each named space to the organization's pin; one audit per space", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([orgConn], false)).status).toBe(200);
    expect((await putSpacePin(team, [spaceConn])).status).toBe(200);
    const schedule = await armedSchedule(team);

    const res = await resetPin([team, ctx.defaultSpaceId]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      connection_ids: [orgConn],
      overrides: [],
      schedules_disabled_count: 0,
    });
    expect(await spacePins(team)).toMatchObject([
      { connection_ids: [orgConn], level: "organization" },
    ]);
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
    const events = await auditsOf("integration.pin.deleted");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      spaceId: team,
      resourceId: `${INTEGRATION}#${AGENT}`,
      before: { connectionIds: [spaceConn], allowAdditionalConnections: false },
    });
  });

  it("with no organization pin, disables the schedules the removed pin leaves unnamed", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    const schedule = await armedSchedule(team);

    const res = await resetPin([team]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ schedules_disabled_count: 1 });
    expect(await scheduleState(schedule.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
  });

  it("is refused whole on an unseen space, and on one the caller does not configure", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    await expectProblem(await resetPin([team, personal]), 404, { code: "not_found" });
    const viewer = await memberContext(ctx, "member", "viewer");
    await expectProblem(await resetPin([team], viewer), 403);
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
    expect(await auditsOf("integration.pin.deleted")).toEqual([]);
  });

  it("is refused whole when the organization's open pin would govern a space enforcing a default", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    expect((await putSpaceDefault(team, [conn], true)).status).toBe(200);
    // The default space runs the agent under no enforced default: the organization's open pin lands.
    expect((await putOrgPin([conn], true)).status).toBe(200);

    await expectProblem(await resetPin([team]), 409, { code: "connection_additions_conflict" });
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
    expect(await auditsOf("integration.pin.deleted")).toEqual([]);
  });

  it("is 404 for an agent the caller does not read", async () => {
    const res = await app.request(`/api/org-integrations/${INTEGRATION}/pins/@orgdef/nope/reset`, {
      method: "POST",
      headers: json(orgOnlyHeaders(ctx)),
      body: JSON.stringify({ space_ids: [team] }),
    });
    await expectProblem(res, 404, { code: "not_found" });
  });
});

describe("the resets, by credential", () => {
  const doors = [
    {
      path: `${ORG_DEFAULT_PATH}/reset`,
      own: (conn: string) => putSpaceDefault(team, [conn], false),
    },
    { path: PIN_RESET_PATH, own: (conn: string) => putSpacePin(team, [conn]) },
  ];

  it("answers 403 to an API key, its own space included: it never holds integrations:configure", async () => {
    const conn = await orgConnection();
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: team,
      createdBy: ctx.user.id,
      scopes: [...getApiKeyAllowedScopes()],
    });
    const headers = { Authorization: `Bearer ${key.rawKey}` };
    for (const door of doors) {
      expect((await door.own(conn)).status).toBe(200);
      for (const spaceIds of [[team], [ctx.defaultSpaceId]]) {
        await expectProblem(await reset(door.path, spaceIds, headers), 403);
      }
    }
    expect(await ownDefaultSpaces()).toEqual([team]);
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
  });

  it("answers 404 to a chat bearer bound to spaces, its own included", async () => {
    const conn = await orgConnection();
    const headers = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: [...orgPermissions("owner"), ...presetPermissions("admin")],
      spaceIds: [team],
    });
    for (const door of doors) {
      expect((await door.own(conn)).status).toBe(200);
      await expectProblem(await reset(door.path, [team], headers), 404);
    }
    expect(await ownDefaultSpaces()).toEqual([team]);
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
  });
});

describe("a personal space converted to a team space", () => {
  /** The personal space's own rows, stored as their doors would (no team connection reaches it). */
  async function personalPins(conn: string, adminOpen: boolean | null) {
    const rows = [
      { userId: ctx.user.id, allowAdditionalConnections: false },
      ...(adminOpen === null ? [] : [{ userId: null, allowAdditionalConnections: adminOpen }]),
    ];
    await db.insert(integrationPins).values(
      rows.map((row) => ({
        ...row,
        spaceId: personal,
        packageId: AGENT,
        integrationId: INTEGRATION,
        connectionIds: [conn],
      })),
    );
  }

  async function convert() {
    await db.update(spaces).set({ orphanedAt: new Date() }).where(eq(spaces.id, personal));
    return convertPersonalSpaceToTeam(ctx.orgId, personal);
  }

  async function isPersonal(): Promise<boolean> {
    const [row] = await db
      .select({ owner: spaces.ownerUserId })
      .from(spaces)
      .where(eq(spaces.id, personal));
    return row!.owner !== null;
  }

  it("brings the organization's enforced default in force, purging the member pins it masks", async () => {
    const conn = await orgConnection();
    await personalPins(conn, null);
    const schedule = await armedSchedule(personal);
    expect((await putOrgDefault([conn], true)).status).toBe(200);

    const { memberPinsCleared } = await convert();
    expect(memberPinsCleared).toEqual([
      { spaceId: personal, userId: ctx.user.id, agentPackageId: AGENT, connectionIds: [conn] },
    ]);
    expect(await memberPinCount(personal)).toBe(0);
    expect(await defaultsInForce(db, personal)).toMatchObject([
      { level: "organization", enforce: true },
    ]);
    // The default names its set: the schedule the member pin named keeps firing.
    expect((await scheduleState(schedule.id)).enabled).toBe(true);
  });

  it("brings the organization's closed pin in force, purging the agent's member pins", async () => {
    const conn = await orgConnection();
    await personalPins(conn, null);
    expect((await putOrgPin([conn], false)).status).toBe(200);

    await convert();
    expect(await memberPinCount(personal)).toBe(0);
  });

  it("keeps the space's own pin and default over the organization's", async () => {
    const conn = await orgConnection();
    await personalPins(conn, false);
    await personalDefault(conn);
    expect((await putOrgPin([conn], false)).status).toBe(200);
    expect((await putOrgDefault([conn], false)).status).toBe(200);

    // Its own closed pin already masked the member pin: a direct write keeps it to see it survive.
    await convert();
    expect(await memberPinCount(personal)).toBe(1);
    expect(await defaultsInForce(db, personal)).toMatchObject([{ level: "space" }]);
  });

  it("is refused, nothing written, where the enforced default would meet its own open pin", async () => {
    const conn = await orgConnection();
    await personalPins(conn, true);
    expect((await putOrgDefault([conn], true)).status).toBe(200);

    await expect(convert()).rejects.toMatchObject({
      status: 409,
      code: "connection_additions_conflict",
    });
    expect(await isPersonal()).toBe(true);
    expect(await memberPinCount(personal)).toBe(1);
  });

  it("is refused, nothing written, where the organization's open pin would meet its own enforced default", async () => {
    const conn = await orgConnection();
    await personalPins(conn, null);
    await db.insert(integrationOrgDefaults).values({
      spaceId: personal,
      integrationId: INTEGRATION,
      connectionIds: [conn],
      enforce: true,
    });
    await db.insert(orgIntegrationPins).values({
      orgId: ctx.orgId,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [conn],
      allowAdditionalConnections: true,
    });

    await expect(convert()).rejects.toMatchObject({
      status: 409,
      code: "connection_additions_conflict",
    });
    expect(await isPersonal()).toBe(true);
  });
});
