// SPDX-License-Identifier: Apache-2.0

/**
 * A package's complete access (`PUT /api/packages/{scope}/{name}/access`, RBAC spec §6.10): the
 * offer's two axes and the team spaces chosen one by one. An offered package is placed and active
 * in every space the axes reach that holds no row of its own; a row always wins.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  orgPackageOffers,
  packageDistTags,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedOrgOffer,
  seedPackage,
  seedPackageShare,
  seedPublishedVersion,
  seedSchedule,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import {
  activatePackage,
  deactivatePackage,
  isPackageActiveHere,
  updateSpacePackage,
} from "../../../src/services/space-packages.ts";
import { createSchedule } from "../../../src/services/scheduler.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";
import { sharePackage } from "../../../src/services/package-shares.ts";
import { setPackageAccess } from "../../../src/services/package-org-offers.ts";
import {
  convertPersonalSpaceToTeam,
  emptyAndDeletePersonalSpace,
} from "../../../src/services/spaces.ts";
import {
  __resetSystemIntegrationsForTest,
  initSystemIntegrations,
} from "../../../src/services/integration-client-registry.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";

const app = getTestApp();

/** The org owner's loopback bearer, capped at the owner's and a space admin's sets minus `drop`. */
const ownerBearer = (options: { spaceIds?: string[]; drop?: string } = {}) =>
  loopbackHeaders(ctx, ctx.orgId, {
    orgRole: "owner",
    permissions: [...orgPermissions("owner"), ...presetPermissions("admin")].filter(
      (permission) => permission !== options.drop,
    ),
    spaceIds: options.spaceIds,
  });

const AGENT = "@offers/worker";
const DRAFT_ONLY = "@offers/draft";
/** A catalog integration the deployment ships but does not auto-activate. */
const CATALOG_SSH = "@offers/ssh";

type Headers = Record<string, string>;

interface Principal {
  userId: string;
  personalSpaceId: string;
  headers: (spaceId?: string) => Headers;
}

let ctx: TestContext;
let teamId: string;
let admin: Principal;
let member: Principal;
let other: Principal;

async function principal(orgRole: "admin" | "member"): Promise<Principal> {
  const user = await createTestUser();
  await addOrgMember(ctx.orgId, user.id, orgRole);
  const listed = await app.request("/api/spaces", {
    headers: { Cookie: user.cookie, "X-Org-Id": ctx.orgId },
  });
  const { data } = (await listed.json()) as { data: { id: string; personal: boolean }[] };
  const own = data.find((space) => space.personal)!;
  return {
    userId: user.id,
    personalSpaceId: own.id,
    headers: (spaceId = own.id) => ({
      Cookie: user.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": spaceId,
    }),
  };
}

type Reach = { all_personal_spaces: boolean; all_team_spaces: boolean };
const EVERYWHERE: Reach = { all_personal_spaces: true, all_team_spaces: true };
const PERSONAL: Reach = { all_personal_spaces: true, all_team_spaces: false };
const TEAMS: Reach = { all_personal_spaces: false, all_team_spaces: true };
const NOWHERE: Reach = { all_personal_spaces: false, all_team_spaces: false };
const accessRaw = (headers: Headers, packageId: string, body: unknown) =>
  app.request(`/api/packages/${packageId}/access`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const access = (headers: Headers, packageId: string, reach: Reach, spaceIds: string[] = []) =>
  accessRaw(headers, packageId, { ...reach, space_ids: spaceIds });
const offer = (
  headers: Headers,
  packageId: string,
  reach: Reach = EVERYWHERE,
  spaceIds: string[] = [],
) => access(headers, packageId, reach, spaceIds);
const withdraw = (headers: Headers, packageId: string, spaceIds: string[] = []) =>
  access(headers, packageId, NOWHERE, spaceIds);

const armedIn = (spaceId: string, packageId = AGENT, userId = ctx.user.id) =>
  seedSchedule({ orgId: ctx.orgId, spaceId, packageId, userId });

const activateIn = (p: Principal, spaceId: string, packageId = AGENT) =>
  app.request(`/api/spaces/${spaceId}/packages`, {
    method: "POST",
    headers: { ...p.headers(spaceId), "Content-Type": "application/json" },
    body: JSON.stringify({ packageId }),
  });

const activeIn = (spaceId: string, id = AGENT) =>
  isPackageActiveHere({ orgId: ctx.orgId, spaceId }, id);

const removeMember = async (p: Principal) => {
  const res = await app.request(`/api/orgs/${ctx.orgId}/members/${p.userId}`, {
    method: "DELETE",
    headers: authHeaders(ctx),
  });
  expect(res.status, await res.clone().text()).toBe(204);
};

const teamSpace = async (name: string, visibility?: "closed") =>
  (await seedSpace({ orgId: ctx.orgId, name, visibility })).id;

const scheduleOf = async (id: string) =>
  (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;

const expectRemoved = async (scheduleId: string) =>
  expect(await scheduleOf(scheduleId)).toMatchObject({
    enabled: false,
    disabledReason: "package_removed",
  });

const offerRows = (packageId: string) =>
  db.select().from(orgPackageOffers).where(eq(orgPackageOffers.packageId, packageId));

async function contextEntry(
  p: Principal,
  spaceId: string,
  integrationId: string,
): Promise<{ active: boolean; connections: unknown[] } | undefined> {
  const res = await app.request("/api/me/context", { headers: p.headers(spaceId) });
  const body = (await res.json()) as {
    connections: { integration_package_id: string; active: boolean; connections: unknown[] }[];
  };
  return body.connections.find((c) => c.integration_package_id === integrationId);
}

async function seedOrgConnection(userId: string, integrationId: string) {
  await db.insert(integrationConnections).values({
    integrationId,
    authKey: "ssh",
    accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
    orgId: ctx.orgId,
    spaceId: null,
    originSpaceId: teamId,
    userId,
    credentialsEncrypted: "x",
    scopesGranted: [],
    label: "Bastion",
  });
}

async function libraryPlacement(p: Principal, packageId: string, type: string, spaceId: string) {
  const res = await app.request(`/api/spaces/${spaceId}/library`, {
    headers: { Cookie: p.headers()["Cookie"]!, "X-Org-Id": ctx.orgId },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as {
    packages: Record<
      string,
      {
        id: string;
        access: Reach & { space_ids: string[] };
        allowed_actions: string[];
        placements: { space_id: string; via: string; state: string; shared_by: null }[];
      }[]
    >;
  };
  return body.packages[type]!.find((row) => row.id === packageId);
}

beforeEach(async () => {
  await truncateAll();
  __resetSystemIntegrationsForTest();
  ctx = await createTestContext({ orgSlug: "offers" });
  teamId = await teamSpace("Team", "closed");
  await seedPackage({
    id: AGENT,
    orgId: ctx.orgId,
    type: "agent",
    homeSpaceId: teamId,
    createdBy: ctx.user.id,
    draftManifest: { name: AGENT, version: "0.1.0", type: "agent", description: "Worker" },
  });
  await seedPublishedVersion(AGENT, "0.1.0");
  await seedPackage({
    id: DRAFT_ONLY,
    orgId: ctx.orgId,
    type: "agent",
    homeSpaceId: teamId,
    draftManifest: { name: DRAFT_ONLY, version: "0.1.0", type: "agent", description: "Draft" },
  });
  await seedPackage({
    id: CATALOG_SSH,
    orgId: null,
    type: "integration",
    source: "system",
    draftManifest: {
      name: CATALOG_SSH,
      version: "1.0.0",
      type: "integration",
      auths: { ssh: { type: "api_key" } },
    },
  });
  admin = await principal("admin");
  member = await principal("member");
  other = await principal("member");
});

describe("PUT /api/packages/{scope}/{name}/access: who may offer", () => {
  it("lets an admin offer, answers the access, is idempotent, and audits once", async () => {
    const first = await offer(admin.headers(teamId), AGENT);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toEqual({ ...EVERYWHERE, space_ids: [], warnings: [] });
    const second = await offer(admin.headers(teamId), AGENT);
    expect(second.status).toBe(200);
    expect(await offerRows(AGENT)).toHaveLength(1);
    expect(
      await db.select().from(auditEvents).where(eq(auditEvents.action, "package.access_changed")),
    ).toHaveLength(1);
  });

  it("keeps an existing offer withdrawable when its last published version is deleted", async () => {
    const headers = admin.headers(teamId);
    expect((await offer(headers, AGENT)).status).toBe(200);
    const deleted = await app.request(`/api/packages/agents/${AGENT}/versions/0.1.0`, {
      method: "DELETE",
      headers,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect((await libraryPlacement(admin, AGENT, "agent", teamId))?.allowed_actions).toContain(
      "set_axes",
    );
    expect((await offer(headers, AGENT)).status).toBe(200);
    expect((await withdraw(headers, AGENT)).status).toBe(200);
    expect((await libraryPlacement(admin, AGENT, "agent", teamId))?.allowed_actions).not.toContain(
      "set_axes",
    );
    await expectProblem(await offer(headers, AGENT), 409, { code: "package_has_no_version" });
  });

  it("asks for a published version whenever the offer reaches a new kind of space, not only when it is created", async () => {
    const headers = admin.headers(teamId);
    expect((await offer(headers, AGENT, PERSONAL)).status).toBe(200);
    const deleted = await app.request(`/api/packages/agents/${AGENT}/versions/0.1.0`, {
      method: "DELETE",
      headers,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    await expectProblem(await offer(headers, AGENT, EVERYWHERE), 409, {
      code: "package_has_no_version",
    });
    expect(await offerRows(AGENT)).toMatchObject([
      { allPersonalSpaces: true, allTeamSpaces: false },
    ]);
  });

  it("refuses space_ids for a system package as a malformed body", async () => {
    const a = await teamSpace("A");
    await expectProblem(await offer(authHeaders(ctx), CATALOG_SSH, PERSONAL, [a]), 400, {
      code: "invalid_request",
      param: "space_ids",
    });
    expect(await offerRows(CATALOG_SSH)).toHaveLength(0);
    expect(await rowIn(a, CATALOG_SSH)).toBeUndefined();
  });

  it("refuses a plain member, whatever the package", async () => {
    const res = await offer(member.headers(), AGENT);
    expect([403, 404]).toContain(res.status);
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("answers 404 to an admin for a package homed in another member's personal space", async () => {
    await seedPackage({
      id: "@offers/private",
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: member.personalSpaceId,
      draftManifest: { name: "@offers/private", version: "0.1.0", type: "agent" },
    });
    await seedPublishedVersion("@offers/private", "0.1.0");
    const res = await offer(admin.headers(teamId), "@offers/private");
    expect(res.status).toBe(404);
    expect(await offerRows("@offers/private")).toHaveLength(0);
  });

  it("refuses a package homed in a space without a published version, but not a system one", async () => {
    const draft = await offer(authHeaders(ctx, { "X-Space-Id": teamId }), DRAFT_ONLY);
    await expectProblem(draft, 409, { code: "package_has_no_version" });
    const system = await offer(authHeaders(ctx), CATALOG_SSH);
    expect(system.status, await system.clone().text()).toBe(200);
  });

  it("refuses a credential confined to a space", async () => {
    const key = await seedApiKey({ orgId: ctx.orgId, spaceId: teamId, createdBy: ctx.user.id });
    const res = await offer(
      { Authorization: `Bearer ${key.rawKey}`, "X-Org-Id": ctx.orgId, "X-Space-Id": teamId },
      AGENT,
    );
    expect([401, 403, 404]).toContain(res.status);
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("refuses an axis to an owner's credential confined to spaces, even one bound to the home", async () => {
    const res = await access(
      { ...ownerBearer({ spaceIds: [teamId] }), "X-Space-Id": teamId },
      AGENT,
      PERSONAL,
    );
    await expectProblem(res, 403);
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("refuses an axis on a package the deployment already activates everywhere, but takes the empty access", async () => {
    await seedPackage({
      id: "@offers/bundled",
      orgId: null,
      type: "skill",
      source: "system",
      draftManifest: { name: "@offers/bundled", version: "1.0.0", type: "skill" },
    });
    await expectProblem(await offer(authHeaders(ctx), "@offers/bundled"), 400, {
      code: "invalid_request",
    });
    expect(await offerRows("@offers/bundled")).toHaveLength(0);
    expect((await withdraw(authHeaders(ctx), "@offers/bundled")).status).toBe(200);
  });

  it("narrows an existing offer on a package the deployment already activates everywhere, keeping it where it runs, and refuses widening it", async () => {
    const bundled = "@offers/bundled";
    await seedPackage({
      id: bundled,
      orgId: null,
      type: "agent",
      source: "system",
      draftManifest: { name: bundled, version: "1.0.0", type: "agent" },
    });
    await seedOrgOffer(ctx.orgId, bundled, { allPersonalSpaces: true, allTeamSpaces: true });
    const configured = await teamSpace("Configured");
    await db.insert(spacePackages).values({
      spaceId: configured,
      packageId: bundled,
      enabled: false,
      placedByOffer: true,
    });
    const rowless = await armedIn(teamId, bundled);
    const onRow = await armedIn(configured, bundled);

    const narrowed = await offer(authHeaders(ctx), bundled, PERSONAL);
    expect(narrowed.status, await narrowed.clone().text()).toBe(200);
    expect(await offerRows(bundled)).toMatchObject([
      { allPersonalSpaces: true, allTeamSpaces: false },
    ]);
    expect(await activeIn(teamId, bundled)).toBe(true);
    expect(await rowIn(configured, bundled)).toMatchObject({ enabled: false, placedByOffer: true });
    for (const schedule of [rowless, onRow]) {
      expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
    }
    await expectProblem(await offer(authHeaders(ctx), bundled, EVERYWHERE), 400, {
      code: "invalid_request",
    });
    expect(await offerRows(bundled)).toMatchObject([
      { allPersonalSpaces: true, allTeamSpaces: false },
    ]);
  });
});

describe("the offer reach", () => {
  const auditsOf = (action: string) =>
    db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, action))
      .orderBy(asc(auditEvents.id));
  const gone = { placed: false, active: false, armed: false };
  const stands = { placed: true, active: true, armed: true };

  it("refuses an old field, a missing field, a wrong type, a repeated or empty space id, and an empty body", async () => {
    const bodies: unknown[] = [
      undefined,
      {},
      { all_personal_spaces: true, all_team_spaces: true },
      { all_personal_spaces: true, space_ids: [] },
      { all_team_spaces: true, space_ids: [] },
      { personal_spaces: "all", all_team_spaces: true, space_ids: [] },
      { personal_spaces: "all", all_personal_spaces: true, all_team_spaces: true, space_ids: [] },
      { all_personal_spaces: "yes", all_team_spaces: true, space_ids: [] },
      { ...EVERYWHERE, space_ids: [], unknown: true },
      { ...EVERYWHERE, space_ids: "spc_x" },
      { ...EVERYWHERE, space_ids: [ctx.defaultSpaceId, ctx.defaultSpaceId] },
      { ...EVERYWHERE, space_ids: [""] },
    ];
    for (const body of bodies) {
      const res = await accessRaw(admin.headers(teamId), AGENT, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("an access reaching no space is no offer row, and a repeat is silent", async () => {
    const headers = admin.headers(teamId);
    expect((await offer(headers, AGENT)).status).toBe(200);
    expect(await offerRows(AGENT)).toHaveLength(1);
    const off = await withdraw(headers, AGENT);
    expect(await off.json()).toEqual({ ...NOWHERE, space_ids: [], warnings: [] });
    expect(await offerRows(AGENT)).toHaveLength(0);
    expect((await withdraw(headers, AGENT)).status).toBe(200);
    expect(await auditsOf("package.access_changed")).toHaveLength(2);
  });

  it("audits an access change with the access before and after, and leaves a repeat silent", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT);
    await offer(headers, AGENT);
    expect(await auditsOf("package.access_changed")).toHaveLength(1);

    expect((await offer(headers, AGENT, PERSONAL)).status).toBe(200);
    await offer(headers, AGENT, PERSONAL);
    expect(await offerRows(AGENT)).toMatchObject([
      { allPersonalSpaces: true, allTeamSpaces: false },
    ]);
    const changed = await auditsOf("package.access_changed");
    expect(changed).toHaveLength(2);
    expect(changed[0]?.before).toEqual({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [],
    });
    expect(changed[0]?.after).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: true,
      spaceIds: [],
    });
    expect(changed[1]?.before).toEqual({
      allPersonalSpaces: true,
      allTeamSpaces: true,
      spaceIds: [],
    });
    expect(changed[1]?.after).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: false,
      spaceIds: [],
    });
  });

  for (const [who, reach] of [
    ["every personal space, no team space", PERSONAL],
    ["every team space, no personal space", TEAMS],
  ] as const) {
    it(`an offer to ${who} is stored and answered as given`, async () => {
      const res = await offer(admin.headers(teamId), AGENT, reach);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ ...reach, space_ids: [], warnings: [] });
      expect(await offerRows(AGENT)).toMatchObject([
        { allPersonalSpaces: reach.all_personal_spaces, allTeamSpaces: reach.all_team_spaces },
      ]);
    });
  }

  it("an offer to the personal spaces alone places nothing in a team space, and the reverse", async () => {
    await offer(admin.headers(teamId), AGENT, PERSONAL);
    expect(await activeIn(member.personalSpaceId)).toBe(true);
    expect(await activeIn(ctx.defaultSpaceId)).toBe(false);
    await offer(admin.headers(teamId), AGENT, TEAMS);
    expect(await activeIn(member.personalSpaceId)).toBe(false);
    expect(await activeIn(ctx.defaultSpaceId)).toBe(true);
  });

  it("an owner of a personal space switches the offered package off there, and the row is an offer row", async () => {
    await offer(admin.headers(teamId), AGENT, PERSONAL);
    const off = await app.request(`/api/spaces/${admin.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: admin.headers(),
    });
    expect(off.status, await off.clone().text()).toBe(204);
    expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({
      enabled: false,
      placedByOffer: true,
    });
    const back = await activateIn(admin, admin.personalSpaceId);
    expect(back.status, await back.clone().text()).toBe(201);
    expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({
      enabled: true,
      placedByOffer: true,
    });
  });

  /** A row under the offer and a schedule armed under it, in each space. */
  async function decideUnderOffer(spaceIds: string[]): Promise<Record<string, string>> {
    const scheduleIds: Record<string, string> = {};
    for (const spaceId of spaceIds) {
      await configure(spaceId, AGENT);
      expect((await rowIn(spaceId, AGENT))?.placedByOffer).toBe(true);
      scheduleIds[spaceId] = (await armedIn(spaceId)).id;
    }
    return scheduleIds;
  }
  const stateIn = async (spaceId: string, scheduleIds: Record<string, string>) => ({
    placed: (await rowIn(spaceId, AGENT)) !== undefined,
    active: await activeIn(spaceId),
    armed: (await scheduleOf(scheduleIds[spaceId]!)).enabled,
  });

  const leavingTheTeamAxis = [
    {
      name: "dropping the team axis keeps exactly the team spaces the body names, as placements of their own",
      act: (headers: Headers, kept: string[]) => offer(headers, AGENT, PERSONAL, kept),
      personalStands: true,
    },
    {
      name: "withdrawing an offer to every space keeps the named team spaces as placements of their own, and empties the personal ones",
      act: (headers: Headers, kept: string[]) => withdraw(headers, AGENT, kept),
      personalStands: false,
    },
  ];
  for (const { name, act, personalStands } of leavingTheTeamAxis) {
    it(name, async () => {
      const headers = admin.headers(teamId);
      await offer(headers, AGENT);
      const running = await teamSpace("Running");
      const switchedOff = await teamSpace("Switched off");
      const alreadyShared = await teamSpace("Already shared");
      await seedPackageShare(alreadyShared, AGENT, ctx.user.id);
      const personals = [admin.personalSpaceId, member.personalSpaceId];
      const scheduleIds = await decideUnderOffer([switchedOff, ...personals]);
      await db
        .update(spacePackages)
        .set({ enabled: false })
        .where(and(eq(spacePackages.spaceId, switchedOff), eq(spacePackages.packageId, AGENT)));
      // Active through the offer alone, with no row.
      const ofRunning = await armedIn(running);
      // Not named: it loses the package with the axis.
      const dropped = await armedIn(ctx.defaultSpaceId);
      const kept = [running, switchedOff, alreadyShared].sort();

      const res = await act(headers, kept);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(((await res.json()) as { space_ids: string[] }).space_ids).toEqual(kept);

      expect(await rowIn(running, AGENT)).toMatchObject({
        enabled: true,
        placedByOffer: false,
        sharedBy: admin.userId,
      });
      expect(await rowIn(switchedOff, AGENT)).toMatchObject({
        enabled: false,
        placedByOffer: false,
        sharedBy: admin.userId,
        inputSettings: { values: {}, locked: [] },
      });
      expect([await activeIn(running), await activeIn(switchedOff)]).toEqual([true, false]);
      expect((await scheduleOf(ofRunning.id)).enabled).toBe(true);
      expect((await scheduleOf(scheduleIds[switchedOff]!)).enabled).toBe(true);
      // A real share keeps its sharer.
      expect(await rowIn(alreadyShared, AGENT)).toMatchObject({ sharedBy: ctx.user.id });
      // The home holds no row; the team space nobody named is out.
      expect(await rowIn(teamId, AGENT)).toBeUndefined();
      expect(await activeIn(ctx.defaultSpaceId)).toBe(false);
      await expectRemoved(dropped.id);
      const changed = await auditsOf("package.access_changed");
      const audit = changed[changed.length - 1];
      expect(audit?.after).toMatchObject({ allPersonalSpaces: personalStands, spaceIds: kept });
      for (const spaceId of personals) {
        expect(await stateIn(spaceId, scheduleIds)).toEqual(personalStands ? stands : gone);
        expect(await activeIn(spaceId)).toBe(personalStands);
      }
      expect(audit?.after).toMatchObject({
        disabledScheduleIds: expect.arrayContaining([
          dropped.id,
          ...(personalStands ? [] : personals.map((id) => scheduleIds[id])),
        ]),
      });
      if (personalStands) {
        expect(await rowIn(other.personalSpaceId, AGENT)).toBeUndefined();
      }
    });
  }

  it("narrowing the personal axis takes every personal space out, not team ones; the team axis turns a placement into an offer row", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT);
    const otherTeam = await teamSpace("Other team");
    const shared = await teamSpace("Shared with");
    await seedPackageShare(shared, AGENT);
    const scheduleIds = await decideUnderOffer([
      otherTeam,
      admin.personalSpaceId,
      member.personalSpaceId,
    ]);

    expect((await offer(headers, AGENT, TEAMS)).status).toBe(200);
    for (const spaceId of [admin.personalSpaceId, member.personalSpaceId]) {
      expect(await stateIn(spaceId, scheduleIds)).toEqual(gone);
      expect(await scheduleOf(scheduleIds[spaceId]!)).toMatchObject({
        disabledReason: "package_removed",
      });
    }
    expect(await stateIn(otherTeam, scheduleIds)).toEqual(stands);
    expect(await rowIn(shared, AGENT)).toMatchObject({ placedByOffer: true, sharedBy: null });
    const [, changed] = await auditsOf("package.access_changed");
    expect(changed?.after).toMatchObject({
      disabledScheduleIds: expect.arrayContaining([
        scheduleIds[admin.personalSpaceId],
        scheduleIds[member.personalSpaceId],
      ]),
    });
  });

  it("widening either axis reaches more spaces at once and removes nothing", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, PERSONAL);
    const otherTeam = await teamSpace("Other team");
    const scheduleIds = await decideUnderOffer([admin.personalSpaceId]);
    expect(await activeIn(otherTeam)).toBe(false);

    expect((await offer(headers, AGENT, EVERYWHERE)).status).toBe(200);
    expect(await activeIn(otherTeam)).toBe(true);
    expect(await stateIn(admin.personalSpaceId, scheduleIds)).toEqual(stands);

    expect((await offer(headers, AGENT, TEAMS)).status).toBe(200);
    expect(await activeIn(member.personalSpaceId)).toBe(false);
    expect((await offer(headers, AGENT, EVERYWHERE)).status).toBe(200);
    expect(await activeIn(member.personalSpaceId)).toBe(true);
  });

  it("narrowing the personal axis disables a schedule armed where the offer alone placed the package", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT);
    const armed = await armedIn(member.personalSpaceId);
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();

    expect((await offer(headers, AGENT, TEAMS)).status).toBe(200);
    await expectRemoved(armed.id);
    const [, changed] = await auditsOf("package.access_changed");
    expect(changed?.after).toMatchObject({ disabledScheduleIds: [armed.id] });
  });

  it("a row a team space writes with no offer reaching it is its own, and outlives a later offer", async () => {
    const a = await teamSpace("A");
    await configure(a, CATALOG_SSH);
    expect(await rowIn(a, CATALOG_SSH)).toMatchObject({ placedByOffer: false });
    const headers = admin.headers(teamId);
    expect((await offer(headers, CATALOG_SSH, EVERYWHERE)).status).toBe(200);
    expect((await withdraw(headers, CATALOG_SSH)).status).toBe(200);
    expect(await rowIn(a, CATALOG_SSH)).toMatchObject({ placedByOffer: false });
  });

  it("a personal space no offer reaches writes no row of a catalog integration", async () => {
    let refusal: unknown;
    await configure(member.personalSpaceId, CATALOG_SSH).catch((err: unknown) => (refusal = err));
    expect(refusal).toMatchObject({ status: 409, code: "personal_space_takes_offers_only" });
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toBeUndefined();
  });

  describe("when the owner of a personal space changes role or leaves", () => {
    const setRole = (userId: string, role: string) =>
      app.request(`/api/orgs/${ctx.orgId}/members/${userId}`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });

    it("a demotion retracts nothing: the reach never reads a role", async () => {
      await offer(admin.headers(teamId), AGENT, PERSONAL);
      await configure(admin.personalSpaceId, AGENT);
      const schedule = await armedIn(admin.personalSpaceId, AGENT, admin.userId);
      const res = await setRole(admin.userId, "member");
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
      expect(await activeIn(admin.personalSpaceId)).toBe(true);
      expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
      expect(await offerRows(AGENT)).toMatchObject([{ allPersonalSpaces: true }]);
    });

    it("an admin's exit retracts nothing either: the orphaned personal space stays reached", async () => {
      await offer(admin.headers(teamId), AGENT, PERSONAL);
      expect((await activateIn(admin, admin.personalSpaceId)).status).toBe(200);
      const schedule = await armedIn(admin.personalSpaceId);
      await removeMember(admin);
      expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
      expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
      expect(await activeIn(admin.personalSpaceId)).toBe(true);
    });

    it("a promotion changes nothing either", async () => {
      await offer(admin.headers(teamId), AGENT, PERSONAL);
      expect(await activeIn(member.personalSpaceId)).toBe(true);
      expect((await setRole(member.userId, "admin")).status).toBe(200);
      expect(await activeIn(member.personalSpaceId)).toBe(true);
    });
  });
});

describe("the spaces chosen one by one", () => {
  const spaceIdsOf = async (res: Response) =>
    ((await res.json()) as { space_ids: string[] }).space_ids;
  const auditsOf = () =>
    db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.access_changed"))
      .orderBy(asc(auditEvents.id));
  const itemDelete = (spaceId: string, headers: Headers = admin.headers(teamId)) =>
    app.request(`/api/packages/${AGENT}/shares/${spaceId}`, { method: "DELETE", headers });

  /** A member who holds `share` in the home (a builder there) and `preset` in `spaceId`. */
  async function sharer(preset: "builder" | "operator", spaceId: string): Promise<Principal> {
    const built = await principal("member");
    await seedSpaceMember({ spaceId: teamId, userId: built.userId, presetRole: "builder" });
    await seedSpaceMember({ spaceId, userId: built.userId, presetRole: preset });
    return built;
  }

  it("places each added team space, removes each dropped one with its schedules, and audits the change", async () => {
    const headers = admin.headers(teamId);
    const a = await teamSpace("A");
    const b = await teamSpace("B");
    const first = await offer(headers, AGENT, NOWHERE, [b, a]);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await spaceIdsOf(first)).toEqual([a, b].sort());
    for (const spaceId of [a, b]) {
      expect(await rowIn(spaceId, AGENT)).toMatchObject({
        enabled: true,
        placedByOffer: false,
        sharedBy: admin.userId,
      });
    }
    expect(await offerRows(AGENT)).toHaveLength(0);
    // The library answers the access in the shape the PUT takes.
    expect((await libraryPlacement(admin, AGENT, "agent", a))?.access).toEqual({
      ...NOWHERE,
      space_ids: [a, b].sort(),
    });
    const [created] = await auditsOf();
    expect(created?.before).toEqual({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [],
    });
    expect(created?.after).toMatchObject({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [a, b].sort(),
    });

    // The same body again writes and audits nothing.
    expect((await offer(headers, AGENT, NOWHERE, [a, b])).status).toBe(200);
    expect(await auditsOf()).toHaveLength(1);

    const armed = await armedIn(b);
    const dropped = await offer(headers, AGENT, NOWHERE, [a]);
    expect(await spaceIdsOf(dropped)).toEqual([a]);
    expect(await rowIn(b, AGENT)).toBeUndefined();
    expect(await rowIn(a, AGENT)).toBeDefined();
    await expectRemoved(armed.id);
    const audits = await auditsOf();
    expect(audits).toHaveLength(2);
    expect(audits[1]?.after).toMatchObject({ spaceIds: [a], disabledScheduleIds: [armed.id] });
  });

  it("changes the chosen spaces with an axis; the team axis turning on makes a chosen space an offer row", async () => {
    const headers = admin.headers(teamId);
    const a = await teamSpace("A");
    await offer(headers, AGENT, PERSONAL, [a]);
    expect(await rowIn(a, AGENT)).toMatchObject({ placedByOffer: false, sharedBy: admin.userId });
    const res = await offer(headers, AGENT, EVERYWHERE);
    expect(await spaceIdsOf(res)).toEqual([]);
    expect(await offerRows(AGENT)).toMatchObject([
      { allPersonalSpaces: true, allTeamSpaces: true },
    ]);
    expect(await rowIn(a, AGENT)).toMatchObject({ placedByOffer: true, sharedBy: null });
    expect(await auditsOf()).toHaveLength(2);
  });

  it("refuses space_ids beside the team axis (400 on space_ids) and writes nothing", async () => {
    const a = await teamSpace("A");
    const res = await offer(admin.headers(teamId), AGENT, TEAMS, [a]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; errors: { field: string }[] };
    expect(body.code).toBe("validation_failed");
    expect(body.errors.map((e) => e.field)).toEqual(["space_ids"]);
    expect(await offerRows(AGENT)).toHaveLength(0);
    expect(await rowIn(a, AGENT)).toBeUndefined();
  });

  it("records the change in the home and each space entered or left in that space", async () => {
    const headers = admin.headers(teamId);
    const a = await teamSpace("A");
    const b = await teamSpace("B");
    await offer(headers, AGENT, NOWHERE, [a, b]);
    await offer(headers, AGENT, NOWHERE, [a]);
    await offer(headers, AGENT, NOWHERE, [a]);
    const events = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, AGENT));
    const where = (action: string) =>
      events.filter((e) => e.action === action).map((e) => e.spaceId);
    expect(where("package.access_changed")).toEqual([teamId, teamId]);
    expect(where("package.space_entered").sort()).toEqual([a, b].sort());
    expect(where("package.space_left")).toEqual([b]);
  });

  it("records a personal-axis change in each personal space it enters or leaves", async () => {
    const personal = (
      await db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, ctx.orgId), isNotNull(spaces.ownerUserId)))
    )
      .map((row) => row.id)
      .sort();
    expect(personal).toContain(member.personalSpaceId);
    expect((await offer(admin.headers(teamId), AGENT, PERSONAL)).status).toBe(200);
    expect((await withdraw(admin.headers(teamId), AGENT)).status).toBe(200);
    const events = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, AGENT));
    const where = (action: string) =>
      events
        .filter((e) => e.action === action)
        .map((e) => e.spaceId)
        .sort();
    expect(where("package.space_entered")).toEqual(personal);
    expect(where("package.space_left")).toEqual(personal);
  });

  it("a credential bound to a set of spaces reads the chosen spaces of its whole set: the access read, written back, removes nothing", async () => {
    const other = await teamSpace("Other", "closed");
    await seedPackageShare(other, AGENT, ctx.user.id);
    const headers = { ...ownerBearer({ spaceIds: [teamId, other] }), "X-Space-Id": teamId };
    const read = await app.request(`/api/spaces/${teamId}/library`, { headers });
    expect(read.status, await read.clone().text()).toBe(200);
    const { packages: listed } = (await read.json()) as {
      packages: { agent: { id: string; access: Reach & { space_ids: string[] } }[] };
    };
    const { access: stored } = listed.agent.find((row) => row.id === AGENT)!;
    expect(stored).toEqual({ ...NOWHERE, space_ids: [other] });

    const written = await accessRaw(headers, AGENT, stored);
    expect(written.status, await written.clone().text()).toBe(200);
    expect(await rowIn(other, AGENT)).toMatchObject({ placedByOffer: false });
    expect(await auditsOf()).toHaveLength(0);
  });

  it.each([
    ["may not", "agents:configure"],
    ["may", undefined],
  ])(
    "turning the team axis off keeps running a pre-ticked space it reached without a row, for a caller who %s activate there, and neither activates nor warns there",
    async (_, drop) => {
      // The agent declares an integration `a` does not run: an activation there would warn.
      const needed = "@offers/needed";
      await seedPackage({
        id: needed,
        orgId: ctx.orgId,
        type: "integration",
        homeSpaceId: teamId,
        draftManifest: localIntegrationManifest({
          name: needed,
          auths: {
            primary: {
              type: "api_key",
              authorizedUris: ["https://api.example.com/**"],
              credentialFields: ["api_key"],
              delivery: httpHeaderDelivery({ name: "Authorization", field: "api_key" }),
            },
          },
          tools_policy: { search: {} },
        }),
      });
      await seedPublishedVersion(needed, "1.0.0");
      await seedPublishedVersion(AGENT, "0.2.0", {
        manifest: {
          name: AGENT,
          version: "0.2.0",
          type: "agent",
          schema_version: "0.2",
          dependencies: { integrations: { [needed]: "^1.0.0" } },
          integrations_configuration: { [needed]: { tools: ["search"], required: true } },
        },
        content: "Do the thing.",
      });
      const a = await teamSpace("A");
      expect((await offer(admin.headers(teamId), AGENT, TEAMS)).status).toBe(200);
      expect(await rowIn(a, AGENT)).toBeUndefined();
      expect(await activeIn(a)).toBe(true);

      const headers = { ...ownerBearer({ drop }), "X-Space-Id": teamId };
      const res = await access(headers, AGENT, NOWHERE, [a]);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await rowIn(a, AGENT)).toMatchObject({ enabled: true, placedByOffer: false });
      expect(await activeIn(a)).toBe(true);
      const { warnings } = (await res.json()) as { warnings: { code: string }[] };
      expect(warnings.filter((w) => w.code === "integration_not_active")).toEqual([]);
      expect(
        await db.select().from(auditEvents).where(eq(auditEvents.action, "package.activated")),
      ).toEqual([]);
    },
  );

  it("answers the axis refusal of the item door before its version refusal", async () => {
    const a = await teamSpace("A");
    expect((await offer(admin.headers(teamId), AGENT, TEAMS)).status).toBe(200);
    await db.delete(packageDistTags).where(eq(packageDistTags.packageId, AGENT));
    const res = await app.request(`/api/packages/${AGENT}/shares`, {
      method: "POST",
      headers: { ...admin.headers(teamId), "Content-Type": "application/json" },
      body: JSON.stringify({ spaceId: a }),
    });
    await expectProblem(res, 409, { code: "space_covered_by_axis" });
  });

  it("lands ON where the caller may activate, OFF where they may not", async () => {
    const on = await teamSpace("On");
    const off = await teamSpace("Off");
    const builder = await sharer("builder", on);
    await seedSpaceMember({ spaceId: off, userId: builder.userId, presetRole: "operator" });
    const res = await offer(builder.headers(teamId), AGENT, NOWHERE, [on, off]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await rowIn(on, AGENT)).toMatchObject({ enabled: true, sharedBy: builder.userId });
    expect(await rowIn(off, AGENT)).toMatchObject({ enabled: false, sharedBy: builder.userId });
    const activated = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.activated"));
    expect(activated).toMatchObject([
      { spaceId: on, resourceId: AGENT, actorId: builder.userId, after: { spaceId: on } },
    ]);
  });

  it("answers 404 for a space the caller cannot see, 400 on space_ids for a personal space or the home, and writes nothing", async () => {
    const headers = admin.headers(teamId);
    const hidden = await teamSpace("Hidden", "closed");
    const builder = await sharer("builder", await teamSpace("Seen"));
    await expectProblem(await offer(builder.headers(teamId), AGENT, NOWHERE, [hidden]), 404);
    await expectProblem(await offer(headers, AGENT, NOWHERE, ["spc_missing"]), 404);
    // A personal space and the home are fields problems of `space_ids`, as on the other two doors.
    const personal = await expectProblem(
      await offer(headers, AGENT, NOWHERE, [admin.personalSpaceId]),
      400,
      { code: "validation_failed" },
    );
    expect(personal.errors).toMatchObject([{ field: "space_ids[0]", code: "personal_space" }]);
    const home = await expectProblem(await offer(headers, AGENT, NOWHERE, [teamId]), 400, {
      code: "validation_failed",
    });
    expect(home.errors).toMatchObject([{ field: "space_ids[0]", code: "home_space" }]);
    expect(await db.select().from(spacePackages).where(eq(spacePackages.packageId, AGENT))).toEqual(
      [],
    );
    expect(await auditsOf()).toHaveLength(0);
  });

  it("answers 404 for a space the caller cannot see even when it holds a placement", async () => {
    const hidden = await teamSpace("Hidden", "closed");
    await seedPackageShare(hidden, AGENT, ctx.user.id);
    const builder = await sharer("builder", await teamSpace("Seen"));
    await expectProblem(await offer(builder.headers(teamId), AGENT, NOWHERE, [hidden]), 404);
    expect(await rowIn(hidden, AGENT)).toMatchObject({ placedByOffer: false });
  });

  it("keeps a placement in a space the caller cannot see, never answers it, and audits it", async () => {
    const hidden = await teamSpace("Hidden", "closed");
    const visible = await teamSpace("Visible");
    await seedPackageShare(hidden, AGENT, ctx.user.id);
    await seedPackageShare(visible, AGENT, ctx.user.id);
    const builder = await sharer("builder", visible);
    const res = await offer(builder.headers(teamId), AGENT, NOWHERE, []);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await spaceIdsOf(res)).toEqual([]);
    expect(await rowIn(visible, AGENT)).toBeUndefined();
    expect(await rowIn(hidden, AGENT)).toMatchObject({ placedByOffer: false });
    const [audit] = await auditsOf();
    expect(audit?.before).toEqual({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [hidden, visible].sort(),
    });
    expect(audit?.after).toMatchObject({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [hidden],
    });
    // The same body again: nothing visible left to change.
    expect(await spaceIdsOf(await offer(builder.headers(teamId), AGENT, NOWHERE, []))).toEqual([]);
    expect(await auditsOf()).toHaveLength(1);
  });

  it("turning the team axis on records the placements of spaces the caller cannot see", async () => {
    const hidden = await teamSpace("Hidden", "closed");
    const visible = await teamSpace("Visible");
    await seedPackageShare(hidden, AGENT, ctx.user.id);
    const change = await setPackageAccess({
      orgId: ctx.orgId,
      packageId: AGENT,
      actor: admin.userId,
      next: { allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [] },
      mayOffer: true,
      placeAs: { sharedBy: admin.userId, authorizeHome: () => true },
      destinations: new Map([[visible, { enabled: true }]]),
    });
    expect(change.before).toEqual({
      allPersonalSpaces: false,
      allTeamSpaces: false,
      spaceIds: [hidden],
    });
    expect(change.after).toEqual({ allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [] });
    expect(change.visible).toEqual(change.after);
    expect(await rowIn(hidden, AGENT)).toMatchObject({ placedByOffer: true });
  });

  it("turning the team axis on makes each chosen space an offer row, with its state and schedules", async () => {
    const headers = admin.headers(teamId);
    const a = await teamSpace("A");
    await offer(headers, AGENT, NOWHERE, [a]);
    await db
      .update(spacePackages)
      .set({ enabled: false, inputSettings: { values: { tone: "dry" }, locked: [] } })
      .where(and(eq(spacePackages.spaceId, a), eq(spacePackages.packageId, AGENT)));
    const armed = await armedIn(a);

    const res = await offer(headers, AGENT, TEAMS);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await spaceIdsOf(res)).toEqual([]);
    expect((await libraryPlacement(admin, AGENT, "agent", a))?.access).toEqual({
      ...TEAMS,
      space_ids: [],
    });
    expect(await rowIn(a, AGENT)).toMatchObject({
      enabled: false,
      placedByOffer: true,
      sharedBy: null,
      inputSettings: { values: { tone: "dry" }, locked: [] },
    });
    expect((await scheduleOf(armed.id)).enabled).toBe(true);
    const audits = await auditsOf();
    expect(audits[audits.length - 1]?.after).not.toHaveProperty("disabledScheduleIds");

    // Turning the axis off with the space unchosen then drops it.
    expect((await offer(headers, AGENT, NOWHERE, [])).status).toBe(200);
    expect(await rowIn(a, AGENT)).toBeUndefined();
    await expectRemoved(armed.id);
  });

  it("refuses the item door for a team space the axis covers, and takes it again once the axis is off", async () => {
    const headers = admin.headers(teamId);
    const a = await teamSpace("A");
    await offer(headers, AGENT, NOWHERE, [a]);
    await offer(headers, AGENT, TEAMS);
    const refused = await itemDelete(a);
    await expectProblem(refused, 409, { code: "space_covered_by_axis" });
    expect(await rowIn(a, AGENT)).toBeDefined();

    await offer(headers, AGENT, PERSONAL, [a]);
    expect((await itemDelete(a)).status).toBe(204);
    expect(await rowIn(a, AGENT)).toBeUndefined();
  });

  describe("authority", () => {
    it("an axis change needs an organization owner or admin: a builder of the home who shares is refused", async () => {
      const builder = await sharer("builder", await teamSpace("A"));
      const res = await offer(builder.headers(teamId), AGENT, PERSONAL);
      expect(res.status).toBe(403);
      expect(await offerRows(AGENT)).toHaveLength(0);
      expect(await auditsOf()).toHaveLength(0);
    });

    it("a builder of the home changes the chosen spaces alone, with the axes as they stand", async () => {
      const a = await teamSpace("A");
      const builder = await sharer("builder", a);
      await offer(admin.headers(teamId), AGENT, PERSONAL);
      const res = await offer(builder.headers(teamId), AGENT, PERSONAL, [a]);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await rowIn(a, AGENT)).toMatchObject({ sharedBy: builder.userId });
      expect(await offerRows(AGENT)).toMatchObject([{ allPersonalSpaces: true }]);
      // The same builder may not move an axis in the same body.
      expect((await offer(builder.headers(teamId), AGENT, NOWHERE, [a])).status).toBe(403);
      expect(await offerRows(AGENT)).toMatchObject([{ allPersonalSpaces: true }]);
    });

    it("the home's viewer changes neither", async () => {
      const a = await teamSpace("A");
      const viewer = await principal("member");
      await seedSpaceMember({ spaceId: teamId, userId: viewer.userId, presetRole: "viewer" });
      expect((await offer(viewer.headers(teamId), AGENT, NOWHERE, [a])).status).toBe(403);
      expect((await offer(viewer.headers(teamId), AGENT, PERSONAL)).status).toBe(403);
      expect(await db.select().from(spacePackages)).toEqual([]);
    });
  });
});

describe("an offered package is placed and active where no row says otherwise", () => {
  it("activates a catalog integration in a member's personal space, and lists it with a reachable connection", async () => {
    await seedOrgConnection(member.userId, CATALOG_SSH);
    expect((await contextEntry(member, member.personalSpaceId, CATALOG_SSH))?.active).toBe(false);

    expect((await offer(authHeaders(ctx), CATALOG_SSH)).status).toBe(200);

    const entry = await contextEntry(member, member.personalSpaceId, CATALOG_SSH);
    expect([entry?.active, entry?.connections.length]).toEqual([true, 1]);
  });

  it("keeps a space that holds an enabled=false row off", async () => {
    await seedOrgConnection(member.userId, CATALOG_SSH);
    await seedSpacePackage(member.personalSpaceId, CATALOG_SSH, { enabled: false });
    expect((await offer(authHeaders(ctx), CATALOG_SSH)).status).toBe(200);
    expect((await contextEntry(member, member.personalSpaceId, CATALOG_SSH))?.active).toBe(false);
    const library = await libraryPlacement(
      member,
      CATALOG_SSH,
      "integration",
      member.personalSpaceId,
    );
    expect(library?.placements).toMatchObject([{ via: "system", state: "inactive" }]);
  });

  it("shows via organization in a space library, active, and the offer flags to an admin", async () => {
    expect((await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(200);
    const row = await libraryPlacement(member, AGENT, "agent", member.personalSpaceId);
    expect(row).toMatchObject({
      access: { ...EVERYWHERE, space_ids: [] },
      allowed_actions: expect.not.arrayContaining(["set_axes"]),
      placements: [
        { space_id: member.personalSpaceId, via: "organization", state: "active", shared_by: null },
      ],
    });
    expect(
      (await libraryPlacement(admin, AGENT, "agent", admin.personalSpaceId))?.allowed_actions,
    ).toContain("set_axes");
  });

  it("is not visible to another organization's spaces", async () => {
    expect((await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(200);
    const foreign = await createTestContext({ orgSlug: "foreign" });
    const res = await app.request(`/api/spaces/${foreign.defaultSpaceId}/library`, {
      headers: authHeaders(foreign),
    });
    const body = (await res.json()) as { packages: Record<string, { id: string }[]> };
    expect(body.packages["agent"]!.map((p) => p.id)).not.toContain(AGENT);
  });
});

describe("withdrawing the offer", () => {
  const teamHeaders = () => authHeaders(ctx, { "X-Space-Id": teamId });

  it("rejects a schedule whose offer was withdrawn after the create preflight", async () => {
    const scope = { orgId: ctx.orgId, spaceId: member.personalSpaceId };
    const actor = { type: "user" as const, id: member.userId };
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(200);
    expect(await isPackageActiveHere(scope, AGENT)).toBe(true);
    const judgedGovernance = await readScheduleGovernance(scope.spaceId, AGENT, member.userId);
    expect((await withdraw(admin.headers(teamId), AGENT)).status).toBe(200);
    await expect(
      createSchedule(scope, AGENT, actor, { cronExpression: "0 * * * *", judgedGovernance }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await db.select().from(schedules)).toHaveLength(0);
  });

  it("disables schedules only in spaces without a row of their own", async () => {
    expect((await offer(teamHeaders(), AGENT)).status).toBe(200);
    const viaOffer = await armedIn(member.personalSpaceId, AGENT, member.userId);
    await seedSpacePackage(other.personalSpaceId, AGENT);
    const viaRow = await armedIn(other.personalSpaceId, AGENT, other.userId);
    // The home keeps the package placed: its schedule is left armed.
    const atHome = await armedIn(teamId);

    expect((await withdraw(teamHeaders(), AGENT)).status).toBe(200);
    expect(await offerRows(AGENT)).toHaveLength(0);

    await expectRemoved(viaOffer.id);
    expect((await scheduleOf(viaRow.id)).enabled).toBe(true);
    expect((await scheduleOf(atHome.id)).enabled).toBe(true);

    const resume = () =>
      app.request(`/api/schedules/${viaOffer.id}`, {
        method: "PATCH",
        headers: { ...member.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
    expect((await resume()).status).toBe(404);
    await expectRemoved(viaOffer.id);
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(200);
    const resumed = await resume();
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    expect(await scheduleOf(viaOffer.id)).toMatchObject({ enabled: true, disabledReason: null });

    const audits = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.access_changed"))
      .orderBy(asc(auditEvents.id));
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits[1]!.after)).toContain(viaOffer.id);
  });

  it("cleans a space holding an offer row the offer no longer reaches", async () => {
    await offer(admin.headers(teamId), AGENT, PERSONAL);
    const stale = await teamSpace("Stale");
    // Left behind by a writer that skipped the retraction.
    await db.insert(spacePackages).values({
      spaceId: stale,
      packageId: AGENT,
      enabled: true,
      placedByOffer: true,
    });
    const schedule = await armedIn(stale);

    expect((await withdraw(teamHeaders(), AGENT)).status).toBe(200);

    expect(await rowIn(stale, AGENT)).toBeUndefined();
    await expectRemoved(schedule.id);
  });

  it("narrowing then withdrawing a system package takes the personal spaces' rows out and keeps a team space's own row", async () => {
    await offer(authHeaders(ctx), CATALOG_SSH);
    for (const [p, spaceId, placedByOffer] of [
      [member, member.personalSpaceId, true],
      [admin, admin.personalSpaceId, true],
      [admin, teamId, false],
    ] as const) {
      expect((await activateIn(p, spaceId, CATALOG_SSH)).status).toBeLessThan(300);
      expect(await rowIn(spaceId, CATALOG_SSH)).toMatchObject({ placedByOffer });
    }

    expect((await offer(admin.headers(teamId), CATALOG_SSH, TEAMS)).status).toBe(200);
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toBeUndefined();
    expect(await rowIn(admin.personalSpaceId, CATALOG_SSH)).toBeUndefined();

    expect((await withdraw(admin.headers(teamId), CATALOG_SSH)).status).toBe(200);
    expect(await rowIn(teamId, CATALOG_SSH)).toMatchObject({ enabled: true });
  });

  it("a system package's offer row in a personal space converted to a team space becomes the space's own, as a team space writes it, and outlives the offer", async () => {
    await offer(authHeaders(ctx), CATALOG_SSH);
    expect((await activateIn(member, member.personalSpaceId, CATALOG_SSH)).status).toBeLessThan(
      300,
    );
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toMatchObject({ placedByOffer: true });
    await removeMember(member);

    await convertPersonalSpaceToTeam(ctx.orgId, member.personalSpaceId);
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toMatchObject({
      placedByOffer: false,
    });
    expect((await withdraw(authHeaders(ctx), CATALOG_SSH)).status).toBe(200);
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toMatchObject({ enabled: true });
  });

  it("is idempotent", async () => {
    expect((await withdraw(authHeaders(ctx), CATALOG_SSH)).status).toBe(200);
    expect(
      await db.select().from(auditEvents).where(eq(auditEvents.action, "package.access_changed")),
    ).toHaveLength(0);
  });
});

describe("converting an orphaned personal space to a team space", () => {
  const SHARED = "@offers/shared";
  const convert = async (spaceId: string) => {
    const res = await app.request(`/api/spaces/${spaceId}/convert-to-team`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  it("keeps a real share while it takes out the rows that stood on the offer", async () => {
    await seedPackage({
      id: SHARED,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: teamId,
      draftManifest: { name: SHARED, version: "0.1.0", type: "agent", description: "Shared" },
    });
    await seedPublishedVersion(SHARED, "0.1.0");
    for (const id of [AGENT, SHARED]) {
      expect((await offer(admin.headers(teamId), id, PERSONAL)).status).toBe(200);
    }
    expect((await activateIn(member, member.personalSpaceId)).status).toBe(200);
    // A row of the space's own (`placed_by_offer = false`), which no door writes in a personal
    // space today.
    await db.insert(spacePackages).values({
      spaceId: member.personalSpaceId,
      packageId: SHARED,
      enabled: true,
      sharedBy: ctx.user.id,
    });
    await removeMember(member);
    const offered = await armedIn(member.personalSpaceId, AGENT);
    const shared = await armedIn(member.personalSpaceId, SHARED);

    await convert(member.personalSpaceId);

    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "space.converted_to_team"));
    expect(audit?.after).toEqual({
      retractedPackageIds: [AGENT],
      disabledScheduleIds: [offered.id],
    });
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    expect(await activeIn(member.personalSpaceId)).toBe(false);
    expect(await offerRows(AGENT)).toHaveLength(1);
    await expectRemoved(offered.id);
    expect(await rowIn(member.personalSpaceId, SHARED)).toMatchObject({
      enabled: true,
      placedByOffer: false,
      sharedBy: ctx.user.id,
    });
    expect(await activeIn(member.personalSpaceId, SHARED)).toBe(true);
    expect(await scheduleOf(shared.id)).toMatchObject({ enabled: true });
  });

  it("leaves a package the deployment activates by default running, its schedules armed", async () => {
    const bundled = "@offers/bundled";
    await seedPackage({
      id: bundled,
      orgId: null,
      type: "agent",
      source: "system",
      draftManifest: { name: bundled, version: "1.0.0", type: "agent" },
    });
    await seedOrgOffer(ctx.orgId, bundled, { allPersonalSpaces: true, allTeamSpaces: false });
    const configured = await principal("member");
    await db.insert(spacePackages).values({
      spaceId: configured.personalSpaceId,
      packageId: bundled,
      enabled: false,
      placedByOffer: true,
    });
    await removeMember(member);
    await removeMember(configured);
    const rowless = await armedIn(member.personalSpaceId, bundled);
    const onRow = await armedIn(configured.personalSpaceId, bundled);

    await convert(member.personalSpaceId);
    await convert(configured.personalSpaceId);

    expect(await activeIn(member.personalSpaceId, bundled)).toBe(true);
    expect(await rowIn(configured.personalSpaceId, bundled)).toMatchObject({
      enabled: false,
      placedByOffer: false,
    });
    for (const schedule of [rowless, onRow]) {
      expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
    }
  });

  it("leaves a package offered to every team space where it is", async () => {
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(200);
    expect((await activateIn(member, member.personalSpaceId)).status).toBe(200);
    await removeMember(member);
    const schedule = await armedIn(member.personalSpaceId, AGENT);

    await convert(member.personalSpaceId);

    expect(await rowIn(member.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
    expect(await activeIn(member.personalSpaceId)).toBe(true);
    expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
  });
});

const rowIn = async (spaceId: string, packageId: string) =>
  (
    await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, packageId)))
  )[0];

const configure = (spaceId: string, packageId: string) =>
  updateSpacePackage({ orgId: ctx.orgId, spaceId }, packageId, {
    inputSettings: { values: {}, locked: [] },
  });

describe("a row created under the offer is a decision about the offer, not a placement", () => {
  const teamHeaders = () => authHeaders(ctx, { "X-Space-Id": teamId });
  const sharesOf = async () => {
    const res = await app.request(`/api/packages/${AGENT}/shares`, { headers: teamHeaders() });
    return ((await res.json()) as { data: { spaceId: string }[] }).data;
  };
  const shareTo = (spaceId: string) =>
    app.request(`/api/packages/${AGENT}/shares`, {
      method: "POST",
      headers: { ...teamHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ spaceId }),
    });
  const moveHome = (spaceId: string, keep: boolean) =>
    app.request(`/api/packages/${AGENT}/home`, {
      method: "PUT",
      headers: { ...teamHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ home_space_id: spaceId, keep_in_previous_home: keep }),
    });
  const switchOff = (spaceId: string) =>
    db
      .update(spacePackages)
      .set({ enabled: false })
      .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, AGENT)));

  it("configures an offered agent through the space API before a local settings row exists", async () => {
    const patch = (modelId: string | null) =>
      app.request(`/api/spaces/${member.personalSpaceId}/packages/${AGENT}`, {
        method: "PATCH",
        headers: { ...member.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ modelId }),
      });
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(200);
    const invalid = await expectProblem(await patch("unknown-model"), 404);
    expect(invalid.detail).toContain("Model 'unknown-model'");
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    const saved = await patch(null);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await rowIn(member.personalSpaceId, AGENT)).toMatchObject({
      enabled: true,
      placedByOffer: true,
    });
    expect((await withdraw(admin.headers(teamId), AGENT)).status).toBe(200);
    expect((await patch(null)).status).toBe(404);
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
  });

  it("answers that a package is not placed here before it validates the settings", async () => {
    const patch = () =>
      app.request(`/api/spaces/${teamId}/packages/${CATALOG_SSH}`, {
        method: "PATCH",
        headers: { ...admin.headers(teamId), "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "unknown-model" }),
      });
    const unplaced = await expectProblem(await patch(), 404);
    expect(unplaced.detail).toContain("is not placed in this space");
    expect((await offer(admin.headers(teamId), CATALOG_SSH, TEAMS)).status).toBe(200);
    const placed = await expectProblem(await patch(), 404);
    expect(placed.detail).toContain("Model 'unknown-model'");
  });

  it("keeps an opt-out when the chosen space is dropped, or the old home's row is dropped by a home move, while the package is offered", async () => {
    const third = await teamSpace("Third", "closed");
    await seedSpacePackage(third, AGENT, { enabled: false });
    await seedSpacePackage(teamId, AGENT, { enabled: false });
    // Offered to every team space with no space chosen: the explicit row stands on the offer.
    expect((await offer(teamHeaders(), AGENT)).status).toBe(200);
    expect(await rowIn(third, AGENT)).toMatchObject({ enabled: false, placedByOffer: true });
    expect(await activeIn(third)).toBe(false);

    expect((await moveHome(third, false)).status).toBe(200);
    expect(await rowIn(teamId, AGENT)).toMatchObject({ enabled: false, placedByOffer: true });
  });

  it("a home move keeping the old home under the team axis makes its row an offer row, so the access read is the one written back", async () => {
    const third = await teamSpace("Third", "closed");
    const settings = { values: { tone: "dry" }, locked: ["tone"] };
    await seedSpacePackage(teamId, AGENT, { enabled: false });
    await db
      .update(spacePackages)
      .set({ inputSettings: settings })
      .where(and(eq(spacePackages.spaceId, teamId), eq(spacePackages.packageId, AGENT)));
    const schedule = await armedIn(teamId);
    expect((await offer(teamHeaders(), AGENT, TEAMS)).status).toBe(200);

    expect((await moveHome(third, true)).status).toBe(200);

    expect(await rowIn(teamId, AGENT)).toMatchObject({
      enabled: false,
      placedByOffer: true,
      inputSettings: settings,
    });
    expect((await scheduleOf(schedule.id)).enabled).toBe(true);
    const read = (await libraryPlacement(admin, AGENT, "agent", third))!.access;
    expect(read).toEqual({ ...TEAMS, space_ids: [] });
    expect((await accessRaw(admin.headers(third), AGENT, read)).status).toBe(200);
    expect(await rowIn(teamId, AGENT)).toMatchObject({ enabled: false, placedByOffer: true });
  });

  it("the doors refuse a space outside the organization, or none, as a 404", async () => {
    const foreign = await createTestContext({ orgSlug: "foreign" });
    for (const spaceId of [foreign.defaultSpaceId, "spc_missing"]) {
      const scope = { orgId: ctx.orgId, spaceId };
      await expect(activatePackage(scope, AGENT)).rejects.toMatchObject({ status: 404 });
      await expect(deactivatePackage(scope, AGENT)).rejects.toMatchObject({ status: 404 });
      await expect(updateSpacePackage(scope, AGENT, { proxyId: null })).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        sharePackage({
          packageId: AGENT,
          spaceId,
          orgId: ctx.orgId,
          placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
          enabled: true,
        }),
      ).rejects.toMatchObject({ status: 404 });
    }
    expect(await db.select().from(spacePackages).where(eq(spacePackages.packageId, AGENT))).toEqual(
      [],
    );
  });

  it("a row of the new home is no offer row: withdrawing the offer after the move keeps it", async () => {
    const third = await teamSpace("Third", "closed");
    await offer(teamHeaders(), AGENT);
    await configure(third, AGENT);
    const schedule = await armedIn(third);
    expect((await moveHome(third, true)).status).toBe(200);
    expect((await rowIn(third, AGENT))?.placedByOffer).toBe(false);

    expect((await withdraw(teamHeaders(), AGENT)).status).toBe(200);

    expect((await rowIn(third, AGENT))?.inputSettings).toEqual({ values: {}, locked: [] });
    expect((await scheduleOf(schedule.id)).enabled).toBe(true);
  });

  it("a narrowing that names an offer row's space makes it the space's own, keeping its state", async () => {
    const third = await teamSpace("Third", "closed");
    await offer(teamHeaders(), AGENT);
    await configure(third, AGENT);
    // An opt-out and settings recorded under the offer: the conversion keeps both.
    const settings = { values: { tone: "dry" }, locked: ["tone"] };
    await db
      .update(spacePackages)
      .set({ enabled: false, inputSettings: settings })
      .where(and(eq(spacePackages.spaceId, third), eq(spacePackages.packageId, AGENT)));
    const schedule = await armedIn(third);

    // The item door adds no space the team axis covers.
    await expect(
      sharePackage({
        packageId: AGENT,
        spaceId: third,
        orgId: ctx.orgId,
        placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
        enabled: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: "space_covered_by_axis" });
    expect(await rowIn(third, AGENT)).toMatchObject({ placedByOffer: true, enabled: false });

    // The offer no longer reaches team spaces, then goes: the space the body names stays.
    expect((await offer(admin.headers(teamId), AGENT, PERSONAL, [third])).status).toBe(200);
    expect(await rowIn(third, AGENT)).toMatchObject({
      placedByOffer: false,
      sharedBy: admin.userId,
      enabled: false,
      inputSettings: settings,
    });
    expect((await withdraw(admin.headers(teamId), AGENT, [third])).status).toBe(200);
    expect(await rowIn(third, AGENT)).toMatchObject({ placedByOffer: false, enabled: false });
    expect((await scheduleOf(schedule.id)).enabled).toBe(true);
    expect((await sharesOf()).map((share) => share.spaceId)).toContain(third);
  });

  it("refuses a share into a team space the team axis covers (409), writing and auditing nothing", async () => {
    const optedOut = await teamSpace("Opted out");
    const running = await teamSpace("Running");
    await offer(admin.headers(teamId), AGENT, TEAMS);
    await configure(optedOut, AGENT);
    await switchOff(optedOut);

    const audited = async () => (await db.select().from(auditEvents)).length;
    const auditedBefore = await audited();
    for (const spaceId of [optedOut, running]) {
      await expectProblem(await shareTo(spaceId), 409, { code: "space_covered_by_axis" });
    }
    expect(await rowIn(optedOut, AGENT)).toMatchObject({ enabled: false, placedByOffer: true });
    expect(await rowIn(running, AGENT)).toBeUndefined();
    expect(await audited()).toBe(auditedBefore);
  });

  it("does not list an offer row as a share, and reports it via organization", async () => {
    await offer(teamHeaders(), AGENT);
    await configure(member.personalSpaceId, AGENT);
    expect(await sharesOf()).toHaveLength(0);
    const row = await libraryPlacement(member, AGENT, "agent", member.personalSpaceId);
    expect(row?.placements.map((p) => p.via)).toEqual(["organization"]);
  });

  it("re-homes an offered package when its author's personal space is swept", async () => {
    await seedPackage({
      id: "@offers/personal",
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: member.personalSpaceId,
      draftManifest: { name: "@offers/personal", version: "0.1.0", type: "agent" },
    });
    await seedOrgOffer(ctx.orgId, "@offers/personal");
    // The default space switched the offered package off: an offer row, until it becomes the home.
    await seedSpacePackage(ctx.defaultSpaceId, "@offers/personal", {
      enabled: false,
      placedByOffer: true,
    });
    await db
      .update(spaces)
      .set({ orphanedAt: new Date(Date.now() - 90 * 86_400_000) })
      .where(eq(spaces.id, member.personalSpaceId));
    const swept = await emptyAndDeletePersonalSpace(ctx.orgId, member.personalSpaceId);
    expect(swept.counts).toEqual({ rehomedPackages: 1, deletedPackages: 0 });
    const [pkg] = await db.select().from(packages).where(eq(packages.id, "@offers/personal"));
    expect(pkg?.homeSpaceId).toBe(ctx.defaultSpaceId);
    expect(await offerRows("@offers/personal")).toHaveLength(1);
    expect(await rowIn(ctx.defaultSpaceId, "@offers/personal")).toMatchObject({
      enabled: false,
      placedByOffer: false,
    });
  });
});

describe("offering an agent names the integrations it leaves behind", () => {
  const DEPS_AGENT = "@offers/with-deps";
  const NOT_OFFERED = "@offers/not-offered";
  const OFFERED = "@offers/already-offered";
  const LISTED = "@offers/listed";

  type Warnings = { warnings: { field: string; code: string; required: boolean }[] };

  const integrationManifest = (name: string) =>
    localIntegrationManifest({
      name,
      auths: {
        primary: {
          type: "api_key",
          authorizedUris: ["https://api.example.com/**"],
          credentialFields: ["api_key"],
          delivery: httpHeaderDelivery({ name: "Authorization", field: "api_key" }),
        },
      },
      tools_policy: { search: {} },
    });

  beforeEach(async () => {
    initSystemIntegrations([
      {
        id: LISTED,
        clients: [
          { id: "listed-sys", auth_key: "primary", client_id: "cid", client_secret: "sec" },
        ],
      },
    ]);
    const ids = [NOT_OFFERED, OFFERED, LISTED];
    for (const id of ids) {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "integration",
        homeSpaceId: teamId,
        draftManifest: integrationManifest(id),
      });
      await seedPublishedVersion(id, "1.0.0");
    }
    await seedOrgOffer(ctx.orgId, OFFERED);
    await seedPackage({
      id: DEPS_AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: teamId,
      draftManifest: { name: DEPS_AGENT, version: "0.1.0", type: "agent", description: "Deps" },
    });
    await seedPublishedVersion(DEPS_AGENT, "0.1.0", {
      manifest: {
        name: DEPS_AGENT,
        version: "0.1.0",
        type: "agent",
        schema_version: "0.2",
        dependencies: { integrations: Object.fromEntries(ids.map((id) => [id, "^1.0.0"])) },
        integrations_configuration: Object.fromEntries(
          ids.map((id) => [id, { tools: ["search"], required: true }]),
        ),
      },
      content: "Do the thing.",
    });
  });

  it("names the integrations that are neither offered nor active by default, one named in SYSTEM_INTEGRATIONS included", async () => {
    const res = await offer(admin.headers(teamId), DEPS_AGENT);
    expect(res.status, await res.clone().text()).toBe(200);
    const { warnings } = (await res.json()) as Warnings;
    // Naming an integration in SYSTEM_INTEGRATIONS only offers a platform client: it is no
    // more active by default than a plain catalogue entry, so it is named too.
    expect(warnings.map((w) => w.field).sort()).toEqual(
      [`integrations.${NOT_OFFERED}`, `integrations.${LISTED}`].sort(),
    );
    for (const warning of warnings) {
      expect(warning).toMatchObject({ code: "integration_not_offered", required: true });
    }
    expect(await offerRows(NOT_OFFERED)).toHaveLength(0);
    expect(await offerRows(LISTED)).toHaveLength(0);
  });

  it("names, for each added space where it lands ON, the integrations that space does not run, as the item door does", async () => {
    const a = await teamSpace("A");
    const b = await teamSpace("B");
    // `a` and `b` run one integration the home does not: the warnings are read in each added space.
    for (const spaceId of [a, b]) await seedSpacePackage(spaceId, NOT_OFFERED);
    const notActive = (warnings: Warnings["warnings"]) =>
      warnings
        .filter((w) => w.code === "integration_not_active")
        .map((w) => w.field)
        .sort();
    const res = await access(admin.headers(teamId), DEPS_AGENT, NOWHERE, [a]);
    expect(res.status, await res.clone().text()).toBe(200);
    const added = ((await res.json()) as Warnings).warnings;
    const shared = await app.request(`/api/packages/${DEPS_AGENT}/shares`, {
      method: "POST",
      headers: { ...admin.headers(teamId), "Content-Type": "application/json" },
      body: JSON.stringify({ spaceId: b }),
    });
    expect(shared.status, await shared.clone().text()).toBe(201);
    const expected = notActive(((await shared.json()) as Warnings).warnings);
    expect(expected).toEqual([`integrations.${LISTED}`]);
    expect(notActive(added)).toEqual(expected);

    // Nothing added: no such warning.
    const again = await access(admin.headers(teamId), DEPS_AGENT, NOWHERE, [a, b]);
    expect(notActive(((await again.json()) as Warnings).warnings)).toEqual([]);
  });

  it("names each added space's own gaps when one call adds several", async () => {
    const a = await teamSpace("A");
    const b = await teamSpace("B");
    await seedSpacePackage(a, NOT_OFFERED);
    const res = await access(admin.headers(teamId), DEPS_AGENT, NOWHERE, [a, b]);
    expect(res.status, await res.clone().text()).toBe(200);
    const { warnings } = (await res.json()) as {
      warnings: { field: string; code: string; message: string }[];
    };
    const notActiveIn = (spaceId: string) =>
      warnings
        .filter(
          (w) =>
            w.code === "integration_not_active" &&
            w.message.includes(`/api/spaces/${spaceId}/packages`),
        )
        .map((w) => w.field)
        .sort();
    expect(notActiveIn(a)).toEqual([`integrations.${LISTED}`]);
    expect(notActiveIn(b)).toEqual(
      [`integrations.${LISTED}`, `integrations.${NOT_OFFERED}`].sort(),
    );
  });

  it("names nothing of a space the agent lands ON in only because the team axis ran it there, for a caller who may not activate there", async () => {
    const c = await teamSpace("C");
    expect((await offer(admin.headers(teamId), DEPS_AGENT, TEAMS)).status).toBe(200);
    const headers = { ...ownerBearer({ drop: "agents:configure" }), "X-Space-Id": teamId };
    const res = await access(headers, DEPS_AGENT, NOWHERE, [c]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await rowIn(c, DEPS_AGENT)).toMatchObject({ enabled: true });
    const { warnings } = (await res.json()) as Warnings;
    expect(warnings.filter((w) => w.code === "integration_not_active")).toEqual([]);
  });

  it("carries no warning for a skill", async () => {
    await seedPackage({
      id: "@offers/notes",
      orgId: ctx.orgId,
      type: "skill",
      homeSpaceId: teamId,
      draftManifest: { name: "@offers/notes", version: "0.1.0", type: "skill" },
    });
    await seedPublishedVersion("@offers/notes", "0.1.0");
    const res = await offer(admin.headers(teamId), "@offers/notes");
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as Warnings).warnings).toEqual([]);
  });

  it("names the integrations that fall short on either axis, and again when the reach of an existing offer changes", async () => {
    const reachIntegration = (reach: Reach) =>
      db
        .update(orgPackageOffers)
        .set({ allPersonalSpaces: reach.all_personal_spaces, allTeamSpaces: reach.all_team_spaces })
        .where(eq(orgPackageOffers.packageId, OFFERED));
    const named = async (reach: Reach, status: number) => {
      const res = await offer(admin.headers(teamId), DEPS_AGENT, reach);
      expect(res.status, await res.clone().text()).toBe(status);
      return ((await res.json()) as Warnings).warnings.map((w) => w.field);
    };
    const offered = `integrations.${OFFERED}`;

    expect(await named(PERSONAL, 200)).not.toContain(offered);
    // An existing offer: the reach changes, the others are still named.
    expect((await named(EVERYWHERE, 200)).sort()).toEqual(
      [`integrations.${NOT_OFFERED}`, `integrations.${LISTED}`].sort(),
    );
    await reachIntegration(PERSONAL);
    expect(await named(PERSONAL, 200)).not.toContain(offered);
    expect(await named(EVERYWHERE, 200)).toContain(offered);
    expect(await named(TEAMS, 200)).toContain(offered);

    await reachIntegration(TEAMS);
    expect(await named(TEAMS, 200)).not.toContain(offered);
    expect(await named(PERSONAL, 200)).toContain(offered);
  });
});
