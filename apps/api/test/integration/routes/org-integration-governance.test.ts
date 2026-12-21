// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of connection governance (#2650): its admin pins (`GET`/`PUT`/`DELETE
 * /api/org-integrations/{scope}/{name}/pins/{agentPackageId}`), its default connection sets
 * (`…/default`), and the resets of team spaces to either (`POST …/reset`). What is in force in a
 * team space is its own, else the organization's; a personal space inherits none
 * (`services/admin-pins-in-force.ts`, `services/defaults-in-force.ts`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  spaceIntegrationDefaults,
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
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { convertPersonalSpaceToTeam } from "../../../src/services/spaces.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import {
  getApiKeyAllowedScopes,
  orgPermissions,
  presetPermissions,
} from "../../../src/lib/permissions.ts";
import { adminPinsInForce } from "../../../src/services/admin-pins-in-force.ts";
import { teamSpaceIds } from "../../../src/services/governance-levels.ts";
import { defaultsInForce } from "../../../src/services/defaults-in-force.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";

const app = getTestApp();

const AGENT = "@orgpin/agent";
const INTEGRATION = "@orgpin/svc";
const ORG_PIN_PATH = `/api/org-integrations/${INTEGRATION}/pins/${AGENT}`;
const ORG_DEFAULT_PATH = `/api/org-integrations/${INTEGRATION}/default`;

let ctx: TestContext;
/** A second team space running the agent, holding no layer of its own unless a test writes one. */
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
      display_name: "Org governance agent",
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
 * A connection of `owner`'s organization shared with every team space: what an organization pin
 * or default may name (unless `clientRef` names a client reaching fewer).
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

const json = (headers: Record<string, string>) => ({
  ...headers,
  "Content-Type": "application/json",
});

function putOrgPin(
  connectionIds: string[],
  open = false,
  headers: Record<string, string> = orgOnlyHeaders(ctx),
) {
  return app.request(ORG_PIN_PATH, {
    method: "PUT",
    headers: json(headers),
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

/** The organization's level as its `GET` answers it, `S` the setting of a space overriding it. */
interface OrgLevelView<S> {
  connection_ids: string[] | null;
  overrides: Array<{ id: string; name: string; value: S; can_reset: boolean }>;
  connections: Array<{ id: string; label: string; owner_name: string | null }>;
}
type OrgPinView = OrgLevelView<{
  connection_ids: string[];
  allow_additional_connections: boolean;
}> & { allow_additional_connections: boolean };
type OrgDefaultView = OrgLevelView<{ connection_ids: string[]; enforce: boolean }> & {
  enforce: boolean;
};

async function orgPinView(as: TestContext = ctx): Promise<OrgPinView> {
  const res = await getOrgPin(as);
  expect(res.status).toBe(200);
  return (await res.json()) as OrgPinView;
}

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

async function orgDefaultView(as: TestContext = ctx): Promise<OrgDefaultView> {
  const res = await app.request(ORG_DEFAULT_PATH, { headers: orgOnlyHeaders(as) });
  expect(res.status).toBe(200);
  return (await res.json()) as OrgDefaultView;
}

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
  reset(`${ORG_PIN_PATH}/reset`, spaceIds, orgOnlyHeaders(as));

function putSpacePin(spaceId: string, connectionIds: string[], open = false) {
  return app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "PUT",
    headers: json(inSpace(spaceId)),
    body: JSON.stringify({ connection_ids: connectionIds, allow_additional_connections: open }),
  });
}

const deleteSpacePin = (spaceId: string) =>
  app.request(`/api/integrations/${INTEGRATION}/pins/${AGENT}`, {
    method: "DELETE",
    headers: inSpace(spaceId),
  });

interface SpacePinDTO {
  agent_package_id: string;
  connection_ids: string[];
  allow_additional_connections: boolean;
  level: string;
  organization: { connection_ids: string[]; allow_additional_connections: boolean } | null;
}

async function spacePins(spaceId: string): Promise<SpacePinDTO[]> {
  const res = await app.request(`/api/integrations/${INTEGRATION}/pins`, {
    headers: inSpace(spaceId),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: SpacePinDTO[] }).data;
}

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

const auditCount = async (action: string) => (await auditsOf(action)).length;

async function ownDefaultSpaces(): Promise<string[]> {
  const rows = await db
    .select({ spaceId: spaceIntegrationDefaults.spaceId })
    .from(spaceIntegrationDefaults)
    .where(eq(spaceIntegrationDefaults.integrationId, INTEGRATION));
  return rows.map((row) => row.spaceId).sort();
}

/** A default of the personal space's own, stored as is (no connection reaches it here). */
const personalDefault = (connectionId: string) =>
  db
    .insert(spaceIntegrationDefaults)
    .values({ spaceId: personal, integrationId: INTEGRATION, connectionIds: [connectionId] });

async function ownPinSpaces(): Promise<string[]> {
  const rows = await db
    .select({ spaceId: integrationPins.spaceId })
    .from(integrationPins)
    .where(and(eq(integrationPins.packageId, AGENT), isNull(integrationPins.userId)));
  return rows.map((row) => row.spaceId).sort();
}

/**
 * The two layers of the organization's level, for the scenarios they share: `put` stores it
 * naming `ids` (a closed pin, a soft default), `putStrict` a closed pin or an enforced default,
 * `putFloor` an open pin or an enforced default, `ownPut`/`ownDelete` a team space's own, `seedOwn`
 * a space's own stored as is.
 */
const LEVELS = [
  {
    level: "pin",
    layer: "admin_pin",
    path: ORG_PIN_PATH,
    audit: { organization: "integration.organization_pin", space: "integration.pin" },
    put: (ids: string[], headers?: Record<string, string>) => putOrgPin(ids, false, headers),
    putStrict: (ids: string[]) => putOrgPin(ids),
    putFloor: (ids: string[]) => putOrgPin(ids, true),
    remove: () => deleteOrgPin(),
    reset: resetPin,
    view: async (as?: TestContext) => (await orgPinView(as)).overrides,
    orgRows: () => db.select().from(orgIntegrationPins),
    ownSpaces: ownPinSpaces,
    seedOwn: (spaceId: string, ids: string[]) =>
      db
        .insert(integrationPins)
        .values({ spaceId, packageId: AGENT, integrationId: INTEGRATION, connectionIds: ids }),
    ownPut: (spaceId: string, ids: string[]) => putSpacePin(spaceId, ids),
    ownDelete: deleteSpacePin,
    inForce: async (spaceId: string) => (await spacePins(spaceId))[0] ?? null,
    wire: { agent_package_id: AGENT },
    /** The `connection_pinned` extension members naming it. */
    pinned: { layer: "admin_pin", level: "organization", agent_package_id: AGENT },
    verdict: () => ({}),
    seedOrgRow: (orgId: string) =>
      db
        .insert(orgIntegrationPins)
        .values({ orgId, packageId: AGENT, integrationId: INTEGRATION, connectionIds: [] }),
    rowsInForce: (spaceId: string) => adminPinsInForce(db, spaceId),
  },
  {
    level: "default",
    layer: "org_default",
    path: ORG_DEFAULT_PATH,
    audit: { organization: "integration.organization_default", space: "integration.org_default" },
    put: (ids: string[], headers?: Record<string, string>) => putOrgDefault(ids, false, headers),
    putStrict: (ids: string[]) => putOrgDefault(ids, true),
    putFloor: (ids: string[]) => putOrgDefault(ids, true),
    remove: deleteOrgDefault,
    reset: resetDefault,
    view: async (as?: TestContext) => (await orgDefaultView(as)).overrides,
    orgRows: () => db.select().from(orgIntegrationDefaults),
    ownSpaces: ownDefaultSpaces,
    seedOwn: (spaceId: string, ids: string[]) =>
      db
        .insert(spaceIntegrationDefaults)
        .values({ spaceId, integrationId: INTEGRATION, connectionIds: ids }),
    ownPut: (spaceId: string, ids: string[]) => putSpaceDefault(spaceId, ids, false),
    ownDelete: deleteSpaceDefault,
    inForce: spaceDefault,
    wire: { enforce: false },
    pinned: { layer: "org_default", level: "organization" },
    verdict: (conn: string) => ({ org_default_connection_ids: [conn] }),
    seedOrgRow: (orgId: string) =>
      db
        .insert(orgIntegrationDefaults)
        .values({ orgId, integrationId: INTEGRATION, connectionIds: [crypto.randomUUID()] }),
    rowsInForce: (spaceId: string) => defaultsInForce(db, spaceId),
  },
] as const;

describe.each(LEVELS)("the organization's $level", (level) => {
  it("audits its writes under the organization's names, a reset as the space's own door", async () => {
    const conn = await orgConnection();
    expect((await level.put([conn])).status).toBe(200);
    expect((await level.ownPut(team, [conn])).status).toBe(200);
    expect((await level.reset([team])).status).toBe(200);
    expect((await level.remove()).status).toBe(200);

    const levels = async (action: string) =>
      (await auditsOf(action)).map((event) => [
        event.spaceId,
        (event.after as { level?: string }).level,
      ]);
    expect(await levels(`${level.audit.organization}.upserted`)).toEqual([[null, "organization"]]);
    expect(await levels(`${level.audit.organization}.deleted`)).toEqual([[null, "organization"]]);
    expect(await levels(`${level.audit.space}.upserted`)).toEqual([[team, "space"]]);
    expect(await levels(`${level.audit.space}.deleted`)).toEqual([[team, "space"]]);
  });

  it("is written with org-integrations:configure only", async () => {
    const conn = await orgConnection();
    const spaceAdmin = await memberContext(ctx, "member", "admin");
    expect((await level.put([conn], orgOnlyHeaders(spaceAdmin))).status).toBe(403);
  });

  it("refuses a target that is not a connection of the organization shared with every team space", async () => {
    // Shared with each team space one by one: not with every team space.
    const sharedOnly = await seedIntegrationConnection(ctx, INTEGRATION);
    await db
      .update(integrationConnections)
      .set({ spaceId: null })
      .where(eq(integrationConnections.id, sharedOnly));
    await seedShares(sharedOnly, [ctx.defaultSpaceId, team]);
    const foreign = await orgConnection({
      owner: await createTestContext({ orgSlug: "elsewhere" }),
    });
    const SECOND = "@orgpin/second";
    await seedConnectionTestIntegration(ctx, SECOND);
    const wrongIntegration = await orgConnection({ integrationId: SECOND });
    // Minted through a client reaching one team space only.
    const restricted = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "primary",
      access: { spaceIds: [team] },
    });
    const narrow = await orgConnection({ clientRef: restricted });

    for (const id of [sharedOnly, foreign, wrongIntegration, narrow, crypto.randomUUID()]) {
      await expectProblem(await level.put([id]), 404, { code: "not_found" });
    }
    expect(await level.orgRows()).toEqual([]);
  });

  it("removed, disables the schedules it leaves unnamed where it was in force, and only there; audited once", async () => {
    const conn = await orgConnection();
    expect((await level.put([conn])).status).toBe(200);
    expect((await level.ownPut(ctx.defaultSpaceId, [conn])).status).toBe(200);
    const inherited = await armedSchedule(team);
    const ownLayer = await armedSchedule(ctx.defaultSpaceId);

    const res = await level.remove();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connection_ids: null, schedules_disabled_count: 1 });
    expect(await scheduleState(inherited.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(ownLayer.id)).enabled).toBe(true);
    expect(await level.inForce(team)).toBeNull();
    expect(await auditCount(`${level.audit.organization}.deleted`)).toBe(1);

    expect(await (await level.remove()).json()).toMatchObject({
      connection_ids: null,
      schedules_disabled_count: 0,
    });
    expect(await auditCount(`${level.audit.organization}.deleted`)).toBe(1);
  });

  it("removed as a floor, purges the member pins and disables the schedules narrowing it", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await level.putFloor([a, b])).status).toBe(200);
    await seedMemberPin(team, [a]);
    const narrowing = await armedSchedule(team, [a]);
    const naming = await armedSchedule(team, [a, b]);

    expect(await (await level.remove()).json()).toMatchObject({ schedules_disabled_count: 1 });
    expect(await memberPinCount(team)).toBe(0);
    expect(await scheduleState(narrowing.id)).toEqual({
      enabled: false,
      reason: "connection_set_unnamed",
    });
    expect((await scheduleState(naming.id)).enabled).toBe(true);
  });

  it("is reset whole or not at all: refused, nothing written, on a space the caller does not see", async () => {
    const conn = await orgConnection();
    const hidden = (await seedSpace({ orgId: ctx.orgId, name: "Direction", visibility: "private" }))
      .id;
    for (const spaceId of [ctx.defaultSpaceId, hidden, personal]) {
      await level.seedOwn(spaceId, [conn]);
    }
    const member = await memberContext(ctx, "member", "admin");

    for (const unseen of [hidden, personal, "spc_nope"]) {
      const res = await level.reset([ctx.defaultSpaceId, unseen], member);
      await expectProblem(res, 404, { code: "not_found" });
    }
    expect(await level.ownSpaces()).toEqual([ctx.defaultSpaceId, hidden, personal].sort());
    expect(await auditsOf(`${level.audit.space}.deleted`)).toEqual([]);
  });

  it("is reset whole or not at all: refused on a space where the caller does not configure integrations", async () => {
    const conn = await orgConnection();
    for (const spaceId of [ctx.defaultSpaceId, team]) await level.seedOwn(spaceId, [conn]);
    const member = await memberContext(ctx, "member", "viewer");
    await seedSpaceMember({ spaceId: team, userId: member.user.id, presetRole: "admin" });

    expect((await level.view(member)).map((o) => [o.id, o.can_reset])).toEqual(
      expect.arrayContaining([
        [team, true],
        [ctx.defaultSpaceId, false],
      ]),
    );
    await expectProblem(await level.reset([team, ctx.defaultSpaceId], member), 403);
    expect(await level.ownSpaces()).toEqual([ctx.defaultSpaceId, team].sort());
    expect((await level.reset([team], member)).status).toBe(200);
    expect(await level.ownSpaces()).toEqual([ctx.defaultSpaceId]);
  });

  it("is in force in every team space holding none of its own, never in a personal one", async () => {
    const conn = await orgConnection();
    expect((await level.put([conn])).status).toBe(200);

    for (const spaceId of [ctx.defaultSpaceId, team]) {
      expect(await level.inForce(spaceId)).toMatchObject({
        ...level.wire,
        connection_ids: [conn],
        level: "organization",
      });
      expect(await resolution(spaceId)).toMatchObject({
        ...level.verdict(conn),
        source: level.layer,
        level: "organization",
        resolved_connection_ids: [conn],
      });
    }
    expect(await level.inForce(personal)).toBeNull();
    expect((await resolution(personal)).source).not.toBe(level.layer);
  });

  it("gives way to a space's own, and comes back when the space deletes it", async () => {
    const [orgConn, spaceConn] = [await orgConnection(), await orgConnection()];
    expect((await level.put([orgConn])).status).toBe(200);
    expect((await level.ownPut(team, [spaceConn])).status).toBe(200);

    expect(await level.inForce(team)).toMatchObject({
      connection_ids: [spaceConn],
      level: "space",
    });
    expect(await resolution(team)).toMatchObject({
      level: "space",
      resolved_connection_ids: [spaceConn],
    });
    expect(await resolution(ctx.defaultSpaceId)).toMatchObject({
      level: "organization",
      resolved_connection_ids: [orgConn],
    });

    expect((await level.ownDelete(team)).status).toBe(200);
    expect(await level.inForce(team)).toMatchObject({
      connection_ids: [orgConn],
      level: "organization",
    });
  });

  it("governs a schedule write in a team space, not in a personal one", async () => {
    expect((await level.putStrict([await orgConnection()])).status).toBe(200);

    const governed = async (spaceId: string) =>
      (await readScheduleGovernance(spaceId, AGENT, ctx.user.id)).layers.has(INTEGRATION);
    expect(await governed(team)).toBe(true);
    expect(await governed(personal)).toBe(false);
  });

  it("is never another organization's", async () => {
    const other = await createTestContext({ orgSlug: "elsewhere" });
    await level.seedOrgRow(ctx.orgId);

    expect(await level.rowsInForce(team)).toHaveLength(1);
    expect(await level.rowsInForce(other.defaultSpaceId)).toEqual([]);
    const res = await app.request(level.path, { headers: orgOnlyHeaders(other) });
    expect(res.status).toBe(404);
  });

  describe("a connection it names", () => {
    it("cannot be deleted while it does", async () => {
      const conn = await orgConnection();
      expect((await level.put([conn])).status).toBe(200);

      const del = () =>
        app.request(`/api/me/connections/${conn}`, { method: "DELETE", headers: authHeaders(ctx) });
      const refused = await expectProblem(await del(), 409, { code: "connection_pinned" });
      expect(refused).toMatchObject(level.pinned);
      expect(refused).not.toHaveProperty("spaceId");
      expect(refused.detail).toContain(
        level.layer === "admin_pin" ? "an organization admin pin" : "an organization default",
      );
      expect((await level.remove()).status).toBe(200);
      expect((await del()).status).toBe(204);
    });

    it("cannot stop being shared with every team space even while it keeps every current one", async () => {
      const conn = await orgConnection();
      expect((await level.put([conn])).status).toBe(200);
      const everyTeamSpace = await teamSpaceIds(db, ctx.orgId);
      expect(everyTeamSpace).toContain(team);

      const narrow = await app.request(`/api/me/connections/${conn}/access`, {
        method: "PUT",
        headers: json(authHeaders(ctx)),
        body: JSON.stringify({ all_team_spaces: false, space_ids: everyTeamSpace }),
      });
      expect(await expectProblem(narrow, 409, { code: "connection_pinned" })).toMatchObject(
        level.pinned,
      );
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
      const [namedClient, freeClient] = [await mint(), await mint()];
      expect((await level.put([await orgConnection({ clientRef: namedClient })])).status).toBe(200);
      await orgConnection({ clientRef: freeClient });
      const chosen = (await teamSpaceIds(db, ctx.orgId)).filter((id) => id !== ctx.defaultSpaceId);
      expect(chosen).toContain(team);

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
    // The organization's read, as the settings write answers the settings read (#2542); a pin
    // write disables no schedule, so it counts none.
    const view = (await res.json()) as OrgPinView;
    expect(view).not.toHaveProperty("schedules_disabled_count");
    expect(view).toEqual(await orgPinView());
    expect(view).toMatchObject({ connection_ids: [orgConn], allow_additional_connections: false });
    expect(await memberPinCount(team)).toBe(0);
    expect(await memberPinCount(ctx.defaultSpaceId)).toBe(1);

    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.organization_pin.upserted"));
    expect(event).toMatchObject({
      spaceId: null,
      resourceType: "integration_organization_pin",
      resourceId: `${INTEGRATION}#${AGENT}`,
      before: null,
      after: {
        connectionIds: [orgConn],
        allowAdditionalConnections: false,
        level: "organization",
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
    expect((await putSpaceDefault(team, [conn], true)).status).toBe(200);
    await expectProblem(await putOrgPin([conn], true), 409, {
      code: "connection_additions_conflict",
    });
    expect((await putOrgPin([conn])).status).toBe(200);

    expect((await putSpaceDefault(team, [conn], false)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    await expectProblem(await putSpaceDefault(team, [conn], true), 409, {
      code: "connection_additions_conflict",
    });
  });

  it("opens over an enforced default of a space where the agent is inactive", async () => {
    const conn = await orgConnection();
    expect((await putSpaceDefault(team, [conn], true)).status).toBe(200);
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

describe("a personal space", () => {
  it("keeps its member pins and schedules through an organization pin write and delete", async () => {
    const [a, b] = [await orgConnection(), await orgConnection()];
    expect((await putMemberPin(personal, [a])).status).toBe(200);
    const schedule = await armedSchedule(personal, [a]);

    expect((await putOrgPin([a, b])).status).toBe(200);
    expect(await memberPinCount(personal)).toBe(1);
    expect((await putOrgPin([a, b], true)).status).toBe(200);
    expect(await (await deleteOrgPin()).json()).toMatchObject({ schedules_disabled_count: 0 });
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
      const { data } = (await res.json()) as {
        data: Array<{ id: string; locked_by: string | null; locked_by_level: string | null }>;
      };
      const row = data.find((entry) => entry.id === conn);
      return row && [row.locked_by, row.locked_by_level];
    };
    expect(await lockIn(team)).toEqual(["admin_pin", "organization"]);
    expect(await lockIn(ctx.defaultSpaceId)).toEqual([null, null]);
  });
});

describe("GET /api/integrations/{packageId}/pins", () => {
  it("lists the organization's pin of an agent placed in the space only", async () => {
    const conn = await orgConnection();
    const rh = (await seedSpace({ orgId: ctx.orgId, name: "RH" })).id;
    const ELSEWHERE = "@orgpin/rh-agent";
    await seedPackage({ id: ELSEWHERE, orgId: ctx.orgId, homeSpaceId: rh, type: "agent" });
    await seedSpacePackage(rh, INTEGRATION);
    expect((await putOrgPin([conn])).status).toBe(200);
    const put = await app.request(`/api/org-integrations/${INTEGRATION}/pins/${ELSEWHERE}`, {
      method: "PUT",
      headers: json(orgOnlyHeaders(ctx)),
      body: JSON.stringify({ connection_ids: [conn] }),
    });
    expect(put.status).toBe(200);

    const agents = async (spaceId: string) =>
      (await spacePins(spaceId)).map((pin) => pin.agent_package_id);
    expect(await agents(team)).toEqual([AGENT]);
    expect(await agents(rh)).toEqual([ELSEWHERE]);
  });

  it("gives a team space's own pin the organization's pin it replaces, and only that", async () => {
    const [own, org] = [await orgConnection(), await orgConnection()];
    const organizationOf = async (spaceId: string) =>
      (await spacePins(spaceId)).map(({ level, organization }) => ({ level, organization }));
    expect((await putSpacePin(team, [own])).status).toBe(200);
    expect(await organizationOf(team)).toEqual([{ level: "space", organization: null }]);

    expect((await putOrgPin([org], true)).status).toBe(200);
    expect(await organizationOf(team)).toEqual([
      {
        level: "space",
        organization: { connection_ids: [org], allow_additional_connections: true },
      },
    ]);
    // A personal space inherits nothing, so its own pin replaces nothing.
    await db.insert(integrationPins).values({
      spaceId: personal,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [own],
    });
    expect(await organizationOf(personal)).toEqual([{ level: "space", organization: null }]);

    expect((await deleteSpacePin(team)).status).toBe(200);
    expect(await organizationOf(team)).toEqual([{ level: "organization", organization: null }]);
  });
});

describe("a team space writing its own pin over the organization's", () => {
  it("purges the member pins when the organization's pin was closed, its own open", async () => {
    const [floor, mine] = [await orgConnection(), await orgConnection()];
    expect((await putOrgPin([floor])).status).toBe(200);
    await seedMemberPin(team, [mine]);

    // From the pin in force: a closed one, which a member pin never survives.
    expect((await putSpacePin(team, [floor], true)).status).toBe(200);
    expect(await memberPinCount(team)).toBe(0);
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
    expect((await putSpaceDefault(team, [conn], true)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);

    await expectProblem(await deleteSpacePin(team), 409, {
      code: "connection_additions_conflict",
    });
    expect(await spacePins(team)).toMatchObject([{ level: "space" }]);
  });

  it("is not refused by the space's enforced default when the agent is inactive there", async () => {
    const conn = await orgConnection();
    expect((await putSpacePin(team, [conn])).status).toBe(200);
    expect((await putSpaceDefault(team, [conn], true)).status).toBe(200);
    expect((await putOrgPin([conn], true)).status).toBe(200);
    await seedSpacePackage(team, AGENT, { enabled: false });

    expect((await deleteSpacePin(team)).status).toBe(200);
    expect(await spacePins(team)).toMatchObject([{ level: "organization", agent_active: false }]);
  });
});

describe("the default in force", () => {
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
      const { data } = (await res.json()) as {
        data: Array<{ id: string; locked_by: string | null; locked_by_level: string | null }>;
      };
      const row = data.find((entry) => entry.id === conn);
      return row && [row.locked_by, row.locked_by_level];
    };
    expect(await lockIn(team)).toEqual(["org_default", "organization"]);
    expect(await lockIn(ctx.defaultSpaceId)).toEqual([null, null]);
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
  it("refuses an empty set", async () => {
    expect((await putOrgDefault([], false)).status).toBe(400);
    expect(await db.select().from(orgIntegrationDefaults)).toEqual([]);
  });

  it("answers the organization's read; audited at the organization's level", async () => {
    const conn = await orgConnection();
    const res = await putOrgDefault([conn], true);
    expect(res.status).toBe(200);
    const { schedules_disabled_count, ...view } = (await res.json()) as OrgDefaultView & {
      schedules_disabled_count: number;
    };
    expect(schedules_disabled_count).toBe(0);
    expect(view).toEqual(await orgDefaultView());
    expect(view).toMatchObject({ connection_ids: [conn], enforce: true });
    const [event] = await auditsOf("integration.organization_default.upserted");
    expect(event).toMatchObject({
      spaceId: null,
      resourceType: "integration_organization_default",
      resourceId: INTEGRATION,
      before: null,
      after: { connectionIds: [conn], enforce: true, level: "organization", memberPinsCleared: [] },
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
    const event = (await auditsOf("integration.organization_default.upserted")).at(-1);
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
    const res = await app.request(`/api/org-integrations/${INTEGRATION}/pins/@orgpin/nope/reset`, {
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
    { path: `${ORG_PIN_PATH}/reset`, own: (conn: string) => putSpacePin(team, [conn]) },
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

  it("judges an MCP instance token per named space, as the session it stands for", async () => {
    const conn = await orgConnection();
    // Configures integrations in the default space, not in the team space it names.
    const member = await memberContext(ctx, "member", "admin");
    const refused = await mcpInstanceDispatchHeaders(app, member);
    const owner = await mcpInstanceDispatchHeaders(app, ctx);
    for (const door of doors) {
      expect((await door.own(conn)).status).toBe(200);
      await expectProblem(await reset(door.path, [team], refused), 403);
      expect((await reset(door.path, [team], owner)).status).toBe(200);
    }
    expect(await ownDefaultSpaces()).toEqual([]);
    expect(await spacePins(team)).toEqual([]);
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
    return convertPersonalSpaceToTeam(ctx.orgId, personal, "Converted");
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
    await db.insert(spaceIntegrationDefaults).values({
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
