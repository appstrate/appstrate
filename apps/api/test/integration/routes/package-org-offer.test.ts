// SPDX-License-Identifier: Apache-2.0

/**
 * Offering a package to its organization (`PUT|DELETE /api/packages/{scope}/{name}/org-offer`,
 * RBAC spec §6.10): placed and active in every space of the organization that
 * holds no row of its own; a row always wins.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  organizationMembers,
  orgPackageOffers,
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
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { isPackageActiveHere, updateSpacePackage } from "../../../src/services/space-packages.ts";
import { createSchedule } from "../../../src/services/scheduler.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";
import { sharePackage } from "../../../src/services/package-shares.ts";
import { reconcilePlacementsAfterRehome } from "../../../src/services/package-placement.ts";
import {
  convertPersonalSpaceToTeam,
  emptyAndDeletePersonalSpace,
} from "../../../src/services/spaces.ts";
import { provisionMember } from "../../../src/services/organizations.ts";
import { isPackageReadableInSpace } from "../../../src/lib/package-access.ts";
import {
  __resetSystemIntegrationsForTest,
  initSystemIntegrations,
} from "../../../src/services/integration-client-registry.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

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
  expect(listed.status, await listed.clone().text()).toBe(200);
  const spaces = (await listed.json()) as { data: { id: string; personal: boolean }[] };
  const own = spaces.data.find((space) => space.personal)!;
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

const offerRaw = (headers: Headers, packageId: string, body: unknown) =>
  app.request(`/api/packages/${packageId}/org-offer`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
type Reach = { personal_spaces: "none" | "admins" | "all"; all_team_spaces: boolean };
const EVERYWHERE: Reach = { personal_spaces: "all", all_team_spaces: true };
const ADMINS: Reach = { personal_spaces: "admins", all_team_spaces: false };
const PERSONAL: Reach = { personal_spaces: "all", all_team_spaces: false };
const TEAMS: Reach = { personal_spaces: "none", all_team_spaces: true };
const offer = (headers: Headers, packageId: string, reach: Reach = EVERYWHERE) =>
  offerRaw(headers, packageId, reach);
const withdraw = (headers: Headers, packageId: string) =>
  app.request(`/api/packages/${packageId}/org-offer`, { method: "DELETE", headers });

const scheduleOf = async (id: string) =>
  (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;

const offerRows = (packageId: string) =>
  db.select().from(orgPackageOffers).where(eq(orgPackageOffers.packageId, packageId));

interface ContextEntry {
  integration_package_id: string;
  active: boolean;
  connections: { id: string }[];
}

/** The integration entry the caller's `GET /api/me/context` lists in `spaceId`, active or not. */
async function contextEntry(
  p: Principal,
  spaceId: string,
  integrationId: string,
): Promise<ContextEntry | undefined> {
  const res = await app.request("/api/me/context", { headers: p.headers(spaceId) });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as { connections: ContextEntry[] };
  return body.connections.find((c) => c.integration_package_id === integrationId);
}

/** An org-scoped connection of `userId`, reachable from every space of its owner. */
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
        org_offer: Reach | null;
        org_offerable: boolean;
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
  teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team", visibility: "closed" })).id;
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

describe("PUT/DELETE /api/packages/{scope}/{name}/org-offer", () => {
  it("lets an admin offer, is idempotent, and audits once", async () => {
    const first = await offer(admin.headers(teamId), AGENT);
    expect(first.status, await first.clone().text()).toBe(201);
    expect(await first.json()).toEqual({
      object: "package_org_offer",
      packageId: AGENT,
      org_offer: EVERYWHERE,
      warnings: [],
    });
    const second = await offer(admin.headers(teamId), AGENT);
    expect(second.status).toBe(200);
    expect(await offerRows(AGENT)).toHaveLength(1);
    const audits = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.offered_to_org"));
    expect(audits).toHaveLength(1);
  });

  it("keeps an existing offer withdrawable when its last published version is deleted", async () => {
    const headers = admin.headers(teamId);
    expect((await offer(headers, AGENT)).status).toBe(201);
    const deleted = await app.request(`/api/packages/agents/${AGENT}/versions/0.1.0`, {
      method: "DELETE",
      headers,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect((await libraryPlacement(admin, AGENT, "agent", teamId))?.org_offerable).toBe(true);
    expect((await offer(headers, AGENT)).status).toBe(200);
    expect((await withdraw(headers, AGENT)).status).toBe(204);
    expect((await libraryPlacement(admin, AGENT, "agent", teamId))?.org_offerable).toBe(false);
    await expectProblem(await offer(headers, AGENT), 409, { code: "package_has_no_version" });
  });

  it("refuses a plain member, whatever the package", async () => {
    const res = await offer(member.headers(), AGENT);
    expect(res.status).toBe(403);
    expect(await offerRows(AGENT)).toHaveLength(0);
    expect((await withdraw(member.headers(), AGENT)).status).toBe(403);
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
    expect(system.status, await system.clone().text()).toBe(201);
  });

  it("refuses a credential confined to a space", async () => {
    const key = await seedApiKey({ orgId: ctx.orgId, spaceId: teamId, createdBy: ctx.user.id });
    const res = await offer(
      { Authorization: `Bearer ${key.rawKey}`, "X-Org-Id": ctx.orgId, "X-Space-Id": teamId },
      AGENT,
    );
    expect([401, 403]).toContain(res.status);
    expect(await offerRows(AGENT)).toHaveLength(0);
  });
});

describe("the offer reach", () => {
  const auditsOf = (action: string) =>
    db.select().from(auditEvents).where(eq(auditEvents.action, action));
  /** The team spaces an offer change or withdrawal turned into explicit placements, sorted. */
  const keptIn = (audit: { after: unknown } | undefined) =>
    [...(audit?.after as { keptSpaceIds: string[] }).keptSpaceIds].sort();
  const activate = (p: Principal, spaceId: string) =>
    app.request(`/api/spaces/${spaceId}/packages`, {
      method: "POST",
      headers: { ...p.headers(spaceId), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: AGENT }),
    });

  it("refuses a body missing an axis, or with an unknown value or member", async () => {
    const headers = admin.headers(teamId);
    for (const body of [
      {},
      { personal_spaces: "all" },
      { all_team_spaces: true },
      { personal_spaces: "everyone", all_team_spaces: true },
      { personal_spaces: "all", all_team_spaces: "yes" },
      { ...EVERYWHERE, unknown: true },
    ]) {
      const res = await offerRaw(headers, AGENT, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const empty = await app.request(`/api/packages/${AGENT}/org-offer`, {
      method: "PUT",
      headers,
    });
    expect(empty.status).toBe(400);
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("refuses an offer that reaches no space, pointing at DELETE", async () => {
    const res = await offer(admin.headers(teamId), AGENT, {
      personal_spaces: "none",
      all_team_spaces: false,
    });
    const problem = await expectProblem(res, 400);
    expect(problem.detail).toContain("DELETE");
    expect(await offerRows(AGENT)).toHaveLength(0);
  });

  it("records a reach to the admins' personal spaces and answers it", async () => {
    // The answer to an offer everywhere is pinned by the first test.
    const res = await offer(admin.headers(teamId), AGENT, ADMINS);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toEqual({
      object: "package_org_offer",
      packageId: AGENT,
      org_offer: ADMINS,
      warnings: [],
    });
    expect((await offerRows(AGENT))[0]).toMatchObject({
      personalSpaces: "admins",
      allTeamSpaces: false,
    });
  });

  it("audits a reach change with the previous reach and leaves a repeat of the same reach silent", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, EVERYWHERE);
    await offer(headers, AGENT, EVERYWHERE);
    expect(await auditsOf("package.offer_changed")).toHaveLength(0);

    expect((await offer(headers, AGENT, ADMINS)).status).toBe(200);
    expect(await offerRows(AGENT)).toHaveLength(1);
    expect((await offerRows(AGENT))[0]).toMatchObject({
      personalSpaces: "admins",
      allTeamSpaces: false,
    });
    const changed = await auditsOf("package.offer_changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]?.before).toEqual({ personalSpaces: "all", allTeamSpaces: true });
    expect(changed[0]?.after).toEqual({
      orgId: ctx.orgId,
      personalSpaces: "admins",
      allTeamSpaces: false,
      keptSpaceIds: [ctx.defaultSpaceId],
    });
    expect(await auditsOf("package.offered_to_org")).toHaveLength(1);

    await offer(headers, AGENT, ADMINS);
    expect(await auditsOf("package.offer_changed")).toHaveLength(1);
  });

  it("an offer to every personal space reaches members and admins, and no team space", async () => {
    expect((await offer(admin.headers(teamId), AGENT, PERSONAL)).status).toBe(201);
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    for (const spaceId of [admin.personalSpaceId, member.personalSpaceId, other.personalSpaceId]) {
      expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId }, AGENT)).toBe(true);
    }
    expect(await isPackageReadableInSpace(otherTeam, AGENT)).toBe(false);
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: otherTeam }, AGENT)).toBe(false);
    // The home keeps it placed whatever the reach.
    expect(await isPackageReadableInSpace(teamId, AGENT)).toBe(true);
    expect(
      (await libraryPlacement(member, AGENT, "agent", member.personalSpaceId))?.org_offer,
    ).toEqual(PERSONAL);
  });

  it("an offer to every team space reaches each of them, and no personal space", async () => {
    expect((await offer(admin.headers(teamId), AGENT, TEAMS)).status).toBe(201);
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: otherTeam }, AGENT)).toBe(true);
    expect((await libraryPlacement(admin, AGENT, "agent", otherTeam))?.placements).toEqual([
      { space_id: otherTeam, via: "organization", state: "active", shared_by: null },
    ]);
    for (const spaceId of [admin.personalSpaceId, member.personalSpaceId]) {
      expect(await isPackageReadableInSpace(spaceId, AGENT)).toBe(false);
      expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId }, AGENT)).toBe(false);
    }
  });

  it("an offer to the admins is placed and active in an admin's personal space, and nowhere else", async () => {
    expect((await offer(admin.headers(teamId), AGENT, ADMINS)).status).toBe(201);

    const own = await libraryPlacement(admin, AGENT, "agent", admin.personalSpaceId);
    expect(own?.org_offer).toEqual(ADMINS);
    expect(own?.placements).toEqual([
      { space_id: admin.personalSpaceId, via: "organization", state: "active", shared_by: null },
    ]);
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: admin.personalSpaceId }, AGENT),
    ).toBe(true);

    // A member's personal space and another team space are not reached.
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    for (const spaceId of [member.personalSpaceId, otherTeam]) {
      expect(await isPackageReadableInSpace(spaceId, AGENT)).toBe(false);
      expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId }, AGENT)).toBe(false);
    }
    // Not placed there and unreadable to the member: the id is not confirmed to exist.
    expect((await activate(member, member.personalSpaceId)).status).toBe(404);
  });

  it("an admin switches an admins-only package off in their own space, and the row is an offer row", async () => {
    await offer(admin.headers(teamId), AGENT, ADMINS);
    const off = await app.request(`/api/spaces/${admin.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: admin.headers(),
    });
    expect(off.status, await off.clone().text()).toBe(204);
    expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({
      enabled: false,
      placedByOffer: true,
    });
    const back = await activate(admin, admin.personalSpaceId);
    expect(back.status, await back.clone().text()).toBe(201);
    expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({
      enabled: true,
      placedByOffer: true,
    });
  });

  it("narrowing an offer everywhere to the admins takes the package away from the spaces no longer reached", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, EVERYWHERE);
    // A decision about the offer in a member's space, and a schedule under the offer alone.
    expect((await activate(member, member.personalSpaceId)).status).toBe(200);
    const ofMember = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: member.personalSpaceId,
      packageId: AGENT,
      userId: member.userId,
    });
    const ofAdmin = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: admin.personalSpaceId,
      packageId: AGENT,
      userId: admin.userId,
    });
    // A real share is no offer row: it stays.
    const shared = (await seedSpace({ orgId: ctx.orgId, name: "Shared with" })).id;
    await seedPackageShare(shared, AGENT);

    expect((await offer(headers, AGENT, ADMINS)).status).toBe(200);

    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    expect(await isPackageReadableInSpace(member.personalSpaceId, AGENT)).toBe(false);
    expect(await scheduleOf(ofMember.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
    expect(await scheduleOf(ofAdmin.id)).toMatchObject({ enabled: true, disabledReason: null });
    expect(await rowIn(shared, AGENT)).toBeDefined();
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: admin.personalSpaceId }, AGENT),
    ).toBe(true);
    const [changed] = await auditsOf("package.offer_changed");
    expect(changed?.after).toMatchObject({ disabledScheduleIds: [ofMember.id] });
  });

  it("widening an admins-only offer to everywhere removes nothing", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, ADMINS);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: admin.personalSpaceId,
      packageId: AGENT,
      userId: admin.userId,
    });
    expect((await offer(headers, AGENT, EVERYWHERE)).status).toBe(200);
    expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
    ).toBe(true);
  });

  /** A row under the offer and a schedule armed under it, in each space. */
  async function decideUnderOffer(spaceIds: string[]): Promise<Record<string, string>> {
    const scheduleIds: Record<string, string> = {};
    for (const spaceId of spaceIds) {
      await configure(spaceId, AGENT);
      expect((await rowIn(spaceId, AGENT))?.placedByOffer).toBe(true);
      const schedule = await seedSchedule({
        orgId: ctx.orgId,
        spaceId,
        packageId: AGENT,
        userId: ctx.user.id,
      });
      scheduleIds[spaceId] = schedule.id;
    }
    return scheduleIds;
  }
  const stateIn = async (spaceId: string, scheduleIds: Record<string, string>) => ({
    placed: (await rowIn(spaceId, AGENT)) !== undefined,
    armed: (await scheduleOf(scheduleIds[spaceId]!)).enabled,
  });

  it("dropping the team axis keeps every team space as it was, as a placement of its own", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, EVERYWHERE);
    const running = (await seedSpace({ orgId: ctx.orgId, name: "Running" })).id;
    const switchedOff = (await seedSpace({ orgId: ctx.orgId, name: "Switched off" })).id;
    const alreadyShared = (await seedSpace({ orgId: ctx.orgId, name: "Already shared" })).id;
    await seedPackageShare(alreadyShared, AGENT, ctx.user.id);
    const scheduleIds = await decideUnderOffer([
      switchedOff,
      admin.personalSpaceId,
      member.personalSpaceId,
    ]);
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(and(eq(spacePackages.spaceId, switchedOff), eq(spacePackages.packageId, AGENT)));
    // Active through the offer alone, with no row.
    const ofRunning = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: running,
      packageId: AGENT,
      userId: ctx.user.id,
    });

    expect((await offer(headers, AGENT, PERSONAL)).status).toBe(200);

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
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: running }, AGENT)).toBe(true);
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: switchedOff }, AGENT)).toBe(
      false,
    );
    expect((await scheduleOf(ofRunning.id)).enabled).toBe(true);
    expect((await scheduleOf(scheduleIds[switchedOff]!)).enabled).toBe(true);
    // The home holds no row, and the personal spaces still stand on the offer alone.
    expect(await rowIn(teamId, AGENT)).toBeUndefined();
    for (const spaceId of [admin.personalSpaceId, member.personalSpaceId]) {
      expect(await rowIn(spaceId, AGENT)).toMatchObject({ placedByOffer: true });
      expect(await stateIn(spaceId, scheduleIds)).toEqual({ placed: true, armed: true });
    }
    expect(await rowIn(other.personalSpaceId, AGENT)).toBeUndefined();
    const [changed] = await auditsOf("package.offer_changed");
    expect(changed?.after).not.toHaveProperty("disabledScheduleIds");
    // A real placement the narrowing left untouched is not one it kept.
    expect(await rowIn(alreadyShared, AGENT)).toMatchObject({ sharedBy: ctx.user.id });
    expect(keptIn(changed)).toEqual([running, switchedOff, ctx.defaultSpaceId].sort());

    const listed = await app.request(`/api/packages/${AGENT}/shares`, { headers });
    const shares = ((await listed.json()) as { data: { spaceId: string }[] }).data;
    expect(shares.map((share) => share.spaceId)).toEqual(
      expect.arrayContaining([running, switchedOff, ctx.defaultSpaceId]),
    );

    // From now on, a team space leaves through a share revoke.
    const revoked = await app.request(`/api/packages/${AGENT}/shares/${running}`, {
      method: "DELETE",
      headers,
    });
    expect(revoked.status, await revoked.clone().text()).toBe(204);
    expect(await rowIn(running, AGENT)).toBeUndefined();
    expect(await scheduleOf(ofRunning.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
    expect(await rowIn(switchedOff, AGENT)).toBeDefined();
  });

  it("withdrawing an offer to every space keeps each team space as a placement of its own, and empties the personal ones", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, EVERYWHERE);
    const running = (await seedSpace({ orgId: ctx.orgId, name: "Running" })).id;
    const switchedOff = (await seedSpace({ orgId: ctx.orgId, name: "Switched off" })).id;
    const scheduleIds = await decideUnderOffer([
      switchedOff,
      admin.personalSpaceId,
      member.personalSpaceId,
    ]);
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(and(eq(spacePackages.spaceId, switchedOff), eq(spacePackages.packageId, AGENT)));
    const ofRunning = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: running,
      packageId: AGENT,
      userId: ctx.user.id,
    });

    expect((await withdraw(headers, AGENT)).status).toBe(204);

    expect(await rowIn(running, AGENT)).toMatchObject({
      enabled: true,
      placedByOffer: false,
      sharedBy: admin.userId,
    });
    expect(await rowIn(switchedOff, AGENT)).toMatchObject({
      enabled: false,
      placedByOffer: false,
      sharedBy: admin.userId,
    });
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: running }, AGENT)).toBe(true);
    expect((await scheduleOf(ofRunning.id)).enabled).toBe(true);
    expect((await scheduleOf(scheduleIds[switchedOff]!)).enabled).toBe(true);
    expect(await rowIn(teamId, AGENT)).toBeUndefined();
    for (const spaceId of [admin.personalSpaceId, member.personalSpaceId]) {
      expect(await stateIn(spaceId, scheduleIds)).toEqual({ placed: false, armed: false });
      expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId }, AGENT)).toBe(false);
    }
    const [withdrawn] = await auditsOf("package.offer_withdrawn");
    expect(withdrawn?.after).toMatchObject({
      disabledScheduleIds: expect.arrayContaining([
        scheduleIds[admin.personalSpaceId],
        scheduleIds[member.personalSpaceId],
      ]),
    });
    expect(keptIn(withdrawn)).toEqual([running, switchedOff, ctx.defaultSpaceId].sort());
  });

  it("withdrawing an offer to the personal spaces only touches no team space", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, PERSONAL);
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    const scheduleIds = await decideUnderOffer([member.personalSpaceId]);

    expect((await withdraw(headers, AGENT)).status).toBe(204);

    expect(await rowIn(otherTeam, AGENT)).toBeUndefined();
    expect(await rowIn(ctx.defaultSpaceId, AGENT)).toBeUndefined();
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: otherTeam }, AGENT)).toBe(false);
    expect(await stateIn(member.personalSpaceId, scheduleIds)).toEqual({
      placed: false,
      armed: false,
    });
    const [withdrawn] = await auditsOf("package.offer_withdrawn");
    expect(withdrawn?.after).toMatchObject({ keptSpaceIds: [] });
  });

  it("narrowing the personal axis takes members' then admins' personal spaces out, not team ones", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, EVERYWHERE);
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    const scheduleIds = await decideUnderOffer([
      otherTeam,
      admin.personalSpaceId,
      member.personalSpaceId,
    ]);

    expect((await offer(headers, AGENT, { ...EVERYWHERE, personal_spaces: "admins" })).status).toBe(
      200,
    );
    expect(await stateIn(member.personalSpaceId, scheduleIds)).toEqual({
      placed: false,
      armed: false,
    });
    for (const spaceId of [admin.personalSpaceId, otherTeam]) {
      expect(await stateIn(spaceId, scheduleIds)).toEqual({ placed: true, armed: true });
    }
    // The team axis stands: nothing became an explicit placement.
    const [changed] = await auditsOf("package.offer_changed");
    expect(changed?.after).toMatchObject({ keptSpaceIds: [] });

    expect((await offer(headers, AGENT, TEAMS)).status).toBe(200);
    expect(await stateIn(admin.personalSpaceId, scheduleIds)).toEqual({
      placed: false,
      armed: false,
    });
    expect(await stateIn(otherTeam, scheduleIds)).toEqual({ placed: true, armed: true });
  });

  it("widening the team axis reaches every team space at once and removes nothing", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, ADMINS);
    const otherTeam = (await seedSpace({ orgId: ctx.orgId, name: "Other team" })).id;
    const scheduleIds = await decideUnderOffer([admin.personalSpaceId]);
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: otherTeam }, AGENT)).toBe(false);

    expect((await offer(headers, AGENT, { ...ADMINS, all_team_spaces: true })).status).toBe(200);

    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: otherTeam }, AGENT)).toBe(true);
    expect(await stateIn(admin.personalSpaceId, scheduleIds)).toEqual({
      placed: true,
      armed: true,
    });
  });

  it("withdrawing an admins-only offer empties the admins' personal spaces", async () => {
    const headers = admin.headers(teamId);
    await offer(headers, AGENT, ADMINS);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: admin.personalSpaceId,
      packageId: AGENT,
      userId: admin.userId,
    });
    expect((await withdraw(headers, AGENT)).status).toBe(204);
    expect(await isPackageReadableInSpace(admin.personalSpaceId, AGENT)).toBe(false);
    expect(await scheduleOf(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
  });

  describe("when the owner of a personal space changes role", () => {
    const setRole = (userId: string, role: string) =>
      app.request(`/api/orgs/${ctx.orgId}/members/${userId}`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });

    it("a demotion takes the admins-only packages out of their personal space", async () => {
      await offer(admin.headers(teamId), AGENT, ADMINS);
      // A decision about the offer, and a schedule armed under it.
      await app.request(`/api/spaces/${admin.personalSpaceId}/packages/${AGENT}`, {
        method: "DELETE",
        headers: admin.headers(),
      });
      expect((await activate(admin, admin.personalSpaceId)).status).toBe(201);
      const schedule = await seedSchedule({
        orgId: ctx.orgId,
        spaceId: admin.personalSpaceId,
        packageId: AGENT,
        userId: admin.userId,
      });

      const res = await setRole(admin.userId, "member");
      expect(res.status, await res.clone().text()).toBe(200);

      expect(await rowIn(admin.personalSpaceId, AGENT)).toBeUndefined();
      expect(await isPackageReadableInSpace(admin.personalSpaceId, AGENT)).toBe(false);
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: admin.personalSpaceId }, AGENT),
      ).toBe(false);
      expect(await scheduleOf(schedule.id)).toMatchObject({
        enabled: false,
        disabledReason: "package_removed",
      });
      // The offer itself stands for the remaining administrators.
      expect((await offerRows(AGENT))[0]).toMatchObject({
        personalSpaces: "admins",
        allTeamSpaces: false,
      });
    });

    it("a demotion takes a system package's own row out of their personal space, not a team space's", async () => {
      await offer(admin.headers(teamId), CATALOG_SSH, ADMINS);
      const activateIn = (spaceId: string) =>
        app.request(`/api/spaces/${spaceId}/packages`, {
          method: "POST",
          headers: { ...admin.headers(spaceId), "Content-Type": "application/json" },
          body: JSON.stringify({ packageId: CATALOG_SSH }),
        });
      // Off by default, a system package lands in a personal space through the offer alone;
      // a team space may hold it on its own.
      expect((await activateIn(admin.personalSpaceId)).status).toBeLessThan(300);
      expect((await activateIn(teamId)).status).toBe(201);
      expect(await rowIn(admin.personalSpaceId, CATALOG_SSH)).toMatchObject({
        enabled: true,
        placedByOffer: true,
      });
      expect(await rowIn(teamId, CATALOG_SSH)).toMatchObject({ placedByOffer: false });

      expect((await setRole(admin.userId, "member")).status).toBe(200);

      expect(await rowIn(admin.personalSpaceId, CATALOG_SSH)).toBeUndefined();
      expect(
        await isPackageActiveHere(
          { orgId: ctx.orgId, spaceId: admin.personalSpaceId },
          CATALOG_SSH,
        ),
      ).toBe(false);
      expect(await rowIn(teamId, CATALOG_SSH)).toMatchObject({ enabled: true });
    });

    it("a demotion leaves a package offered to every personal space where it is", async () => {
      await offer(admin.headers(teamId), AGENT, EVERYWHERE);
      const schedule = await seedSchedule({
        orgId: ctx.orgId,
        spaceId: admin.personalSpaceId,
        packageId: AGENT,
        userId: admin.userId,
      });
      expect((await setRole(admin.userId, "member")).status).toBe(200);
      expect(await scheduleOf(schedule.id)).toMatchObject({ enabled: true });
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: admin.personalSpaceId }, AGENT),
      ).toBe(true);
    });

    it("an admin's exit takes the admins-only packages out: a re-invite as member does not bring them back", async () => {
      await offer(admin.headers(teamId), AGENT, ADMINS);
      const second = await principal("admin");
      for (const p of [admin, second]) {
        expect((await activate(p, p.personalSpaceId)).status).toBe(200);
        expect(await rowIn(p.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
      }
      const schedule = await seedSchedule({
        orgId: ctx.orgId,
        spaceId: admin.personalSpaceId,
        packageId: AGENT,
        userId: admin.userId,
      });

      for (const p of [admin, second]) {
        const res = await app.request(`/api/orgs/${ctx.orgId}/members/${p.userId}`, {
          method: "DELETE",
          headers: authHeaders(ctx),
        });
        expect(res.status, await res.clone().text()).toBe(204);
        expect(await rowIn(p.personalSpaceId, AGENT)).toBeUndefined();
      }
      expect((await scheduleOf(schedule.id)).enabled).toBe(false);

      await db.transaction((tx) => provisionMember(tx, ctx.orgId, second.userId, "member"));
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: second.personalSpaceId }, AGENT),
      ).toBe(false);
      // The offer itself stands for the remaining administrators.
      expect((await offerRows(AGENT))[0]).toMatchObject({
        personalSpaces: "admins",
        allTeamSpaces: false,
      });
    });

    it("an admin's exit then a conversion of their personal space does not bring the package back", async () => {
      await offer(admin.headers(teamId), AGENT, ADMINS);
      expect((await activate(admin, admin.personalSpaceId)).status).toBe(200);
      expect(await rowIn(admin.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
      const res = await app.request(`/api/orgs/${ctx.orgId}/members/${admin.userId}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBe(204);
      expect(await rowIn(admin.personalSpaceId, AGENT)).toBeUndefined();

      await convertPersonalSpaceToTeam(ctx.orgId, admin.personalSpaceId);

      expect(await rowIn(admin.personalSpaceId, AGENT)).toBeUndefined();
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: admin.personalSpaceId }, AGENT),
      ).toBe(false);
    });

    it("audits the schedules a demotion disabled", async () => {
      await offer(admin.headers(teamId), AGENT, ADMINS);
      const schedule = await seedSchedule({
        orgId: ctx.orgId,
        spaceId: admin.personalSpaceId,
        packageId: AGENT,
        userId: admin.userId,
      });
      expect((await setRole(admin.userId, "member")).status).toBe(200);
      const [audit] = await auditsOf("org.member_role_updated");
      expect(audit?.after).toMatchObject({ role: "member", disabledScheduleIds: [schedule.id] });
    });

    it("a promotion reaches the new admin's personal space at once", async () => {
      await offer(admin.headers(teamId), AGENT, ADMINS);
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
      ).toBe(false);
      expect((await setRole(member.userId, "admin")).status).toBe(200);
      expect(
        await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
      ).toBe(true);
    });
  });
});

describe("an offered package is placed and active where no row says otherwise", () => {
  it("activates a catalog integration in a member's personal space, and lists it with a reachable connection", async () => {
    await seedOrgConnection(member.userId, CATALOG_SSH);
    expect((await contextEntry(member, member.personalSpaceId, CATALOG_SSH))?.active).toBe(false);

    expect((await offer(authHeaders(ctx), CATALOG_SSH)).status).toBe(201);

    const entry = await contextEntry(member, member.personalSpaceId, CATALOG_SSH);
    expect(entry?.active).toBe(true);
    expect(entry?.connections).toHaveLength(1);
    const library = await libraryPlacement(
      member,
      CATALOG_SSH,
      "integration",
      member.personalSpaceId,
    );
    expect(library?.placements).toMatchObject([{ via: "organization", state: "active" }]);
  });

  it("keeps a space that holds an enabled=false row off", async () => {
    await seedOrgConnection(member.userId, CATALOG_SSH);
    await seedSpacePackage(member.personalSpaceId, CATALOG_SSH, { enabled: false });
    expect((await offer(authHeaders(ctx), CATALOG_SSH)).status).toBe(201);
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
    expect((await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(201);
    const row = await libraryPlacement(member, AGENT, "agent", member.personalSpaceId);
    expect(row?.org_offer).toEqual(EVERYWHERE);
    expect(row?.org_offerable).toBe(false);
    expect(row?.placements).toEqual([
      { space_id: member.personalSpaceId, via: "organization", state: "active", shared_by: null },
    ]);
    const asAdmin = await libraryPlacement(admin, AGENT, "agent", admin.personalSpaceId);
    expect(asAdmin?.org_offerable).toBe(true);
  });

  it("is not visible to another organization's spaces", async () => {
    expect((await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(201);
    const foreign = await createTestContext({ orgSlug: "foreign" });
    const res = await app.request(`/api/spaces/${foreign.defaultSpaceId}/library`, {
      headers: authHeaders(foreign),
    });
    const body = (await res.json()) as { packages: Record<string, { id: string }[]> };
    expect(body.packages["agent"]!.map((p) => p.id)).not.toContain(AGENT);
  });
});

describe("withdrawing the offer", () => {
  it("rejects a schedule whose offer was withdrawn after the create preflight", async () => {
    const scope = { orgId: ctx.orgId, spaceId: member.personalSpaceId };
    const actor = { type: "user" as const, id: member.userId };
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(201);
    expect(await isPackageActiveHere(scope, AGENT)).toBe(true);
    const judgedGovernance = await readScheduleGovernance(scope.spaceId, AGENT, member.userId);
    expect((await withdraw(admin.headers(teamId), AGENT)).status).toBe(204);
    await expect(
      createSchedule(scope, AGENT, actor, { cronExpression: "0 * * * *", judgedGovernance }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await db.select().from(schedules)).toHaveLength(0);
  });

  it("disables schedules only in spaces without a row of their own", async () => {
    expect((await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(201);
    // Active by the offer alone.
    const viaOffer = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: member.personalSpaceId,
      packageId: AGENT,
      userId: member.userId,
    });
    // Active by a row of its own.
    await seedSpacePackage(other.personalSpaceId, AGENT);
    const viaRow = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: other.personalSpaceId,
      packageId: AGENT,
      userId: other.userId,
    });
    // The home keeps the package placed: its schedule is left armed.
    const atHome = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: teamId,
      packageId: AGENT,
      userId: ctx.user.id,
    });

    const res = await withdraw(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    expect(res.status).toBe(204);
    expect(await offerRows(AGENT)).toHaveLength(0);

    const read = async (id: string) =>
      (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;
    expect((await read(viaOffer.id)).enabled).toBe(false);
    expect((await read(viaOffer.id)).disabledReason).toBe("package_removed");
    expect((await read(viaRow.id)).enabled).toBe(true);
    expect((await read(atHome.id)).enabled).toBe(true);

    const resume = () =>
      app.request(`/api/schedules/${viaOffer.id}`, {
        method: "PATCH",
        headers: { ...member.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
    expect((await resume()).status).toBe(404);
    expect(await read(viaOffer.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(201);
    const resumed = await resume();
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    expect(await read(viaOffer.id)).toMatchObject({ enabled: true, disabledReason: null });

    const audits = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "package.offer_withdrawn")));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]!.after)).toContain(viaOffer.id);
  });

  const activateIn = (p: Principal, spaceId: string, packageId: string) =>
    app.request(`/api/spaces/${spaceId}/packages`, {
      method: "POST",
      headers: { ...p.headers(spaceId), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId }),
    });

  it("cleans a space that left the reach earlier without being cleaned", async () => {
    await offer(admin.headers(teamId), AGENT, ADMINS);
    expect((await activateIn(admin, admin.personalSpaceId, AGENT)).status).toBe(200);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: admin.personalSpaceId,
      packageId: AGENT,
      userId: admin.userId,
    });
    // Out of the reach behind the retraction's back: the offer row is now stale.
    await db
      .update(organizationMembers)
      .set({ role: "member" })
      .where(
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, admin.userId)),
      );

    expect((await withdraw(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(204);

    expect(await rowIn(admin.personalSpaceId, AGENT)).toBeUndefined();
    expect(await scheduleOf(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
  });

  it("narrowing then withdrawing a system package keeps a team space's row and a real share, not a personal space's row", async () => {
    // The system package, and an agent with a real share, both offered to everyone.
    await offer(authHeaders(ctx), CATALOG_SSH, EVERYWHERE);
    await offer(admin.headers(teamId), AGENT, EVERYWHERE);
    const shared = (await seedSpace({ orgId: ctx.orgId, name: "Shared with" })).id;
    await seedPackageShare(shared, AGENT);
    for (const [p, spaceId, placedByOffer] of [
      [member, member.personalSpaceId, true],
      [admin, admin.personalSpaceId, true],
      [admin, teamId, false],
    ] as const) {
      expect((await activateIn(p, spaceId, CATALOG_SSH)).status).toBeLessThan(300);
      expect(await rowIn(spaceId, CATALOG_SSH)).toMatchObject({ placedByOffer });
    }

    for (const id of [CATALOG_SSH, AGENT]) {
      expect((await offer(admin.headers(teamId), id, ADMINS)).status).toBe(200);
    }
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toBeUndefined();
    expect(await rowIn(admin.personalSpaceId, CATALOG_SSH)).toBeDefined();
    expect(await rowIn(teamId, CATALOG_SSH)).toMatchObject({ enabled: true });
    expect(await rowIn(shared, AGENT)).toBeDefined();

    for (const id of [CATALOG_SSH, AGENT]) {
      expect((await withdraw(admin.headers(teamId), id)).status).toBe(204);
    }
    expect(await rowIn(admin.personalSpaceId, CATALOG_SSH)).toBeUndefined();
    expect(await rowIn(teamId, CATALOG_SSH)).toMatchObject({ enabled: true });
    expect(await rowIn(shared, AGENT)).toBeDefined();
  });

  it("a system package's offer row in a personal space converted to a team space stands on the offer like any team space's: a withdraw keeps it as a placement", async () => {
    await offer(authHeaders(ctx), CATALOG_SSH, EVERYWHERE);
    expect((await activateIn(member, member.personalSpaceId, CATALOG_SSH)).status).toBeLessThan(
      300,
    );
    const removed = await app.request(`/api/orgs/${ctx.orgId}/members/${member.userId}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(removed.status, await removed.clone().text()).toBe(204);
    // Still reached by `personal_spaces: all` while orphaned: the row survives the exit.
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toBeDefined();

    await convertPersonalSpaceToTeam(ctx.orgId, member.personalSpaceId);
    // Reached through `all_team_spaces` now, the row still stands on the offer alone.
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toMatchObject({
      placedByOffer: true,
    });
    expect((await withdraw(authHeaders(ctx), CATALOG_SSH)).status).toBe(204);
    expect(await rowIn(member.personalSpaceId, CATALOG_SSH)).toMatchObject({
      placedByOffer: false,
      enabled: true,
    });
  });

  it("is idempotent", async () => {
    expect((await withdraw(authHeaders(ctx), CATALOG_SSH)).status).toBe(204);
    const audits = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.offer_withdrawn"));
    expect(audits).toHaveLength(0);
  });
});

describe("converting an orphaned personal space to a team space", () => {
  const SHARED = "@offers/shared";
  const activateAgent = (p: Principal) =>
    app.request(`/api/spaces/${p.personalSpaceId}/packages`, {
      method: "POST",
      headers: { ...p.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: AGENT }),
    });
  const removeMember = async (p: Principal) => {
    const res = await app.request(`/api/orgs/${ctx.orgId}/members/${p.userId}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBe(204);
  };
  const convert = async (spaceId: string) => {
    const res = await app.request(`/api/spaces/${spaceId}/convert-to-team`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  /** Armed in the orphaned space by a remaining member: the departed owner's own stopped with them. */
  const armedIn = (spaceId: string, packageId: string) =>
    seedSchedule({ orgId: ctx.orgId, spaceId, packageId, userId: ctx.user.id });

  it("takes out what stood on an offer that reaches no team space", async () => {
    expect((await offer(admin.headers(teamId), AGENT, PERSONAL)).status).toBe(201);
    expect((await activateAgent(member)).status).toBe(200);
    expect(await rowIn(member.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
    await removeMember(member);
    const offered = await armedIn(member.personalSpaceId, AGENT);
    // Still reached by `personal_spaces: all` while orphaned.
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
    ).toBe(true);

    await convert(member.personalSpaceId);

    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
    ).toBe(false);
    expect(await scheduleOf(offered.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
    // The offer itself stands.
    expect(await offerRows(AGENT)).toHaveLength(1);
  });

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
      expect((await offer(admin.headers(teamId), id, PERSONAL)).status).toBe(201);
    }
    expect((await activateAgent(member)).status).toBe(200);
    // A row of the space's own (`placed_by_offer = false`), which no door writes in a personal space today.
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

    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    expect(await scheduleOf(offered.id)).toMatchObject({
      enabled: false,
      disabledReason: "package_removed",
    });
    expect(await rowIn(member.personalSpaceId, SHARED)).toMatchObject({
      enabled: true,
      placedByOffer: false,
      sharedBy: ctx.user.id,
    });
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, SHARED),
    ).toBe(true);
    expect(await scheduleOf(shared.id)).toMatchObject({ enabled: true });
  });

  it("leaves a package offered to every team space where it is", async () => {
    expect((await offer(admin.headers(teamId), AGENT, EVERYWHERE)).status).toBe(201);
    expect((await activateAgent(member)).status).toBe(200);
    await removeMember(member);
    const schedule = await armedIn(member.personalSpaceId, AGENT);

    await convert(member.personalSpaceId);

    expect(await rowIn(member.personalSpaceId, AGENT)).toMatchObject({ placedByOffer: true });
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
    ).toBe(true);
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
  it("configures an offered agent through the space API before a local settings row exists", async () => {
    const headers = { ...member.headers(), "Content-Type": "application/json" };
    const patch = (modelId: string | null) =>
      app.request(`/api/spaces/${member.personalSpaceId}/packages/${AGENT}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ modelId }),
      });
    expect((await offer(admin.headers(teamId), AGENT)).status).toBe(201);
    const invalid = await expectProblem(await patch("unknown-model"), 404);
    expect(invalid.detail).toContain("Model 'unknown-model'");
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    const saved = await patch(null);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await rowIn(member.personalSpaceId, AGENT)).toMatchObject({
      enabled: true,
      placedByOffer: true,
    });
    expect((await withdraw(admin.headers(teamId), AGENT)).status).toBe(204);
    expect((await patch(null)).status).toBe(404);
    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
  });

  it("configuring in a space under the offer, then withdrawing, leaves nothing placed or active there", async () => {
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    await configure(member.personalSpaceId, AGENT);
    expect((await rowIn(member.personalSpaceId, AGENT))?.placedByOffer).toBe(true);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: member.personalSpaceId,
      packageId: AGENT,
      userId: member.userId,
    });

    expect((await withdraw(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(204);

    expect(await rowIn(member.personalSpaceId, AGENT)).toBeUndefined();
    expect(await isPackageReadableInSpace(member.personalSpaceId, AGENT)).toBe(false);
    expect(
      await isPackageActiveHere({ orgId: ctx.orgId, spaceId: member.personalSpaceId }, AGENT),
    ).toBe(false);
    const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(after!.enabled).toBe(false);
    expect(after!.disabledReason).toBe("package_removed");
  });

  it("activating an already-offered package answers 200 and records an offer row", async () => {
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    const res = await app.request(`/api/spaces/${member.personalSpaceId}/packages`, {
      method: "POST",
      headers: { ...member.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: AGENT }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const row = await rowIn(member.personalSpaceId, AGENT);
    expect(row?.enabled).toBe(true);
    expect(row?.placedByOffer).toBe(true);
  });

  it("keeps an opt-out when a share is revoked while the package is offered", async () => {
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third", visibility: "closed" })).id;
    await seedSpacePackage(third, AGENT, { enabled: false });
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    const res = await app.request(`/api/packages/${AGENT}/shares/${third}`, {
      method: "DELETE",
      headers: authHeaders(ctx, { "X-Space-Id": teamId }),
    });
    expect(res.status, await res.clone().text()).toBe(204);
    const row = await rowIn(third, AGENT);
    expect(row?.enabled).toBe(false);
    expect(row?.placedByOffer).toBe(true);
    expect(await isPackageActiveHere({ orgId: ctx.orgId, spaceId: third }, AGENT)).toBe(false);
  });

  it("keeps an opt-out through a home move that drops the old home's row", async () => {
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third", visibility: "closed" })).id;
    await seedSpacePackage(teamId, AGENT, { enabled: false });
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    const outcome = await db.transaction((tx) =>
      reconcilePlacementsAfterRehome(tx, {
        packageId: AGENT,
        newHomeSpaceId: third,
        previousHome: { spaceId: teamId, keep: false },
      }),
    );
    expect(outcome).toEqual({ kept: false, disabledScheduleIds: [] });
    const row = await rowIn(teamId, AGENT);
    expect(row?.enabled).toBe(false);
    expect(row?.placedByOffer).toBe(true);
  });

  it("a row of the new home is no offer row: withdrawing the offer after the move keeps it", async () => {
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third", visibility: "closed" })).id;
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    await configure(third, AGENT);
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: third,
      packageId: AGENT,
      userId: ctx.user.id,
    });
    await db.transaction((tx) =>
      reconcilePlacementsAfterRehome(tx, {
        packageId: AGENT,
        newHomeSpaceId: third,
        previousHome: { spaceId: teamId, keep: true },
      }),
    );
    await db.update(packages).set({ homeSpaceId: third }).where(eq(packages.id, AGENT));
    expect((await rowIn(third, AGENT))?.placedByOffer).toBe(false);

    expect((await withdraw(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT)).status).toBe(204);

    const row = await rowIn(third, AGENT);
    expect(row?.inputSettings).toEqual({ values: {}, locked: [] });
    const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(after!.enabled).toBe(true);
  });

  it("a real share over an offer row survives the withdrawal", async () => {
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third", visibility: "closed" })).id;
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    await configure(third, AGENT);
    const shared = await sharePackage({
      packageId: AGENT,
      spaceId: third,
      orgId: ctx.orgId,
      placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
      enabled: true,
    });
    // Configured under the offer, the row was already on: a placement, no activation.
    expect(shared).toEqual({ placed: true, activated: false });
    expect((await rowIn(third, AGENT))?.placedByOffer).toBe(false);

    await withdraw(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    expect(await rowIn(third, AGENT)).toMatchObject({
      placedByOffer: false,
      sharedBy: ctx.user.id,
    });
    const listed = await app.request(`/api/packages/${AGENT}/shares`, {
      headers: authHeaders(ctx, { "X-Space-Id": teamId }),
    });
    const shares = ((await listed.json()) as { data: { spaceId: string }[] }).data;
    expect(shares.map((share) => share.spaceId)).toContain(third);
  });

  it("a share over an offer row makes it the space's own, keeping its state, and it survives a narrowing", async () => {
    const third = (await seedSpace({ orgId: ctx.orgId, name: "Third", visibility: "closed" })).id;
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    await configure(third, AGENT);
    // An opt-out and settings recorded under the offer: the conversion keeps both.
    const settings = { values: { tone: "dry" }, locked: ["tone"] };
    await db
      .update(spacePackages)
      .set({ enabled: false, inputSettings: settings })
      .where(and(eq(spacePackages.spaceId, third), eq(spacePackages.packageId, AGENT)));
    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: third,
      packageId: AGENT,
      userId: ctx.user.id,
    });

    const shared = await sharePackage({
      packageId: AGENT,
      spaceId: third,
      orgId: ctx.orgId,
      placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
      enabled: true,
    });
    expect(shared).toEqual({ placed: true, activated: false });
    expect(await rowIn(third, AGENT)).toMatchObject({
      placedByOffer: false,
      sharedBy: ctx.user.id,
      enabled: false,
      inputSettings: settings,
    });
    expect((await scheduleOf(schedule.id)).enabled).toBe(true);

    // The offer no longer reaches team spaces: the space's own placement stays.
    expect((await offer(admin.headers(teamId), AGENT, PERSONAL)).status).toBe(200);
    expect(await rowIn(third, AGENT)).toMatchObject({ placedByOffer: false, enabled: false });
    expect((await scheduleOf(schedule.id)).enabled).toBe(true);
  });

  it("audits a share over the offer as a placement, never as an activation that did not happen", async () => {
    const headers = authHeaders(ctx, { "X-Space-Id": teamId });
    const optedOut = (await seedSpace({ orgId: ctx.orgId, name: "Opted out" })).id;
    const running = (await seedSpace({ orgId: ctx.orgId, name: "Running" })).id;
    await offer(admin.headers(teamId), AGENT, TEAMS);
    await configure(optedOut, AGENT);
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(and(eq(spacePackages.spaceId, optedOut), eq(spacePackages.packageId, AGENT)));
    const audited = async (action: string) =>
      (
        await db
          .select()
          .from(auditEvents)
          .where(and(eq(auditEvents.action, action), eq(auditEvents.resourceId, AGENT)))
      ).map((event) => (event.after as { spaceId: string }).spaceId);
    const shareTo = (spaceId: string) =>
      app.request(`/api/packages/${AGENT}/shares`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ spaceId }),
      });
    const before = await audited("package.shared");

    expect((await shareTo(optedOut)).status).toBe(201);
    // Active through the offer already: the new row changes what it stands on, not its state.
    expect((await shareTo(running)).status).toBe(201);

    expect(await rowIn(optedOut, AGENT)).toMatchObject({ enabled: false, placedByOffer: false });
    expect(await rowIn(running, AGENT)).toMatchObject({ enabled: true, placedByOffer: false });
    expect(await audited("package.shared")).toEqual([...before, optedOut, running]);
    expect(await audited("package.activated")).toEqual([]);
  });

  it("does not list an offer row as a share, and reports it via organization", async () => {
    await offer(authHeaders(ctx, { "X-Space-Id": teamId }), AGENT);
    await configure(member.personalSpaceId, AGENT);
    const listed = await app.request(`/api/packages/${AGENT}/shares`, {
      headers: authHeaders(ctx, { "X-Space-Id": teamId }),
    });
    expect(((await listed.json()) as { data: unknown[] }).data).toHaveLength(0);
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
    await seedOrgOffer(ctx.orgId, "@offers/personal", {
      personalSpaces: "all",
      allTeamSpaces: true,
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
    for (const id of [NOT_OFFERED, OFFERED, LISTED]) {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "integration",
        homeSpaceId: teamId,
        draftManifest: integrationManifest(id),
      });
      await seedPublishedVersion(id, "1.0.0");
    }
    await seedOrgOffer(ctx.orgId, OFFERED, { personalSpaces: "all", allTeamSpaces: true });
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
        dependencies: {
          integrations: { [NOT_OFFERED]: "^1.0.0", [OFFERED]: "^1.0.0", [LISTED]: "^1.0.0" },
        },
        integrations_configuration: {
          [NOT_OFFERED]: { tools: ["search"], required: true },
          [OFFERED]: { tools: ["search"], required: true },
          [LISTED]: { tools: ["search"], required: true },
        },
      },
      content: "Do the thing.",
    });
  });

  it("names the integrations that are neither offered nor active by default, one named in SYSTEM_INTEGRATIONS included", async () => {
    const res = await offer(admin.headers(teamId), DEPS_AGENT);
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as Warnings;
    // Naming an integration in SYSTEM_INTEGRATIONS only offers a platform client: it is no
    // more active by default than a plain catalogue entry, so it is named too.
    expect(body.warnings.map((w) => w.field).sort()).toEqual(
      [`integrations.${NOT_OFFERED}`, `integrations.${LISTED}`].sort(),
    );
    for (const warning of body.warnings) {
      expect(warning).toMatchObject({ code: "integration_not_offered", required: true });
    }
    expect(await offerRows(NOT_OFFERED)).toHaveLength(0);
    expect(await offerRows(LISTED)).toHaveLength(0);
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
    expect(res.status, await res.clone().text()).toBe(201);
    expect(((await res.json()) as Warnings).warnings).toEqual([]);
  });

  it("still names them when the reach of an existing offer changes", async () => {
    expect((await offer(admin.headers(teamId), DEPS_AGENT, ADMINS)).status).toBe(201);
    const res = await offer(admin.headers(teamId), DEPS_AGENT, EVERYWHERE);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as Warnings).warnings).toEqual([
      expect.objectContaining({ code: "integration_not_offered" }),
      expect.objectContaining({ code: "integration_not_offered" }),
    ]);
  });

  it("names an offered integration whose reach falls short of the agent's on either axis", async () => {
    const reachIntegration = (reach: Reach) =>
      db
        .update(orgPackageOffers)
        .set({ personalSpaces: reach.personal_spaces, allTeamSpaces: reach.all_team_spaces })
        .where(eq(orgPackageOffers.packageId, OFFERED));
    const namesOffered = async (reach: Reach) => {
      const res = await offer(admin.headers(teamId), DEPS_AGENT, reach);
      expect(res.status, await res.clone().text()).toBeLessThan(300);
      return ((await res.json()) as Warnings).warnings.some(
        (w) => w.field === `integrations.${OFFERED}`,
      );
    };

    await reachIntegration(ADMINS);
    expect(await namesOffered(ADMINS)).toBe(false);
    expect(await namesOffered(PERSONAL)).toBe(true);
    expect(await namesOffered({ ...ADMINS, all_team_spaces: true })).toBe(true);

    await reachIntegration(TEAMS);
    expect(await namesOffered(TEAMS)).toBe(false);
    expect(await namesOffered({ ...TEAMS, personal_spaces: "admins" })).toBe(true);
  });
});
