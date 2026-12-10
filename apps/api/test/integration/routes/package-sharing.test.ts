// SPDX-License-Identifier: Apache-2.0

/**
 * Sharing a package over HTTP (RBAC spec §6.10).
 *
 * Four claims, and the suite is organised around them:
 *
 *   1. AUTHORITY is the home space's `<type>:share`, and nothing else — a
 *      viewer of the home is refused, a caller who cannot reach the package at
 *      all gets 404 instead of 403, and no API key ever holds the verb.
 *   2. OFFERED IS NOT ACTIVATED. An `available` offer to the organization makes
 *      the package READABLE in a personal space and never runnable: the run
 *      route stays 404 until its owner switches it on, what they then run is
 *      the author's LATEST PUBLISHED version (a later publish reaches them), and
 *      withdrawing the offer removes the placement.
 *   3. A PERSONAL SPACE TAKES ONLY THE OFFER. No share lands there, a person is
 *      no share target, and switching on what is neither the space's own, nor
 *      offered, nor on by the deployment's default is a 409.
 *   4. NOTHING LEAKS. Another member's personal space is not targetable by id,
 *      and an organization admin who was shared a package homed in somebody's
 *      personal space reads it without thereby reaching that space.
 *
 * A last section covers the copy key (`org_settings.restrict_package_copy`),
 * which exists because `share` protects the link and not the content.
 */

import { asRecord } from "@appstrate/core/safe-json";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { and, desc, eq, ne } from "drizzle-orm";
import {
  auditEvents,
  organizationMembers,
  organizations,
  packageDistTags,
  packages,
  spacePackages,
} from "@appstrate/db/schema";
import { sql } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { sharePackage } from "../../../src/services/package-shares.ts";
import { activatePackage, isPackageActiveHere } from "../../../src/services/space-packages.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { assertDbMissing, expectProblem, getDbRow } from "../../helpers/assertions.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedSpacePackage,
  seedPackage,
  seedPackageShare,
  seedPackageVersion,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpaceRole,
  loseVersionArchive,
} from "../../helpers/seed.ts";
import {
  createFakeOrchestrator,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { _setOrchestratorForTesting } from "../../../src/services/orchestrator/index.ts";
import { buildMinimalZip, uploadPackageZip } from "../../../src/services/package-storage.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { runs } from "@appstrate/db/schema";
import { seedSchedule } from "../../helpers/seed.ts";
import { computeIntegrity } from "@appstrate/core/integrity";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const AGENT = "@shares/worker";
const SKILL = "@shares/helper";
/** Homed in the AUTHOR's personal space — the package an admin may not reach. */
const PRIVATE_AGENT = "@shares/private";

type Headers = Record<string, string>;

interface Principal {
  userId: string;
  headers: (spaceId?: string) => Headers;
  /** Their own personal space, provisioned by the `GET /api/spaces` repair. */
  personalSpaceId: string;
}

let ctx: TestContext;
/**
 * The home of `AGENT` and `SKILL`. A CLOSED space of its own, deliberately not
 * the organization's default one: `spaces_default_is_open` forces the default
 * space open, so every org member would reach it (and the package installed
 * there) through its `default_role` alone — which would make every "cannot see
 * it" assertion below vacuous.
 */
let homeId: string;
/** A team space, used as a non-personal share target. */
let teamId: string;
/** An OPEN team space: every member reaches it, so a home builder can share there. */
let openId: string;

let author: Principal;
let viewer: Principal;
let recipient: Principal;
let guest: Principal;
/** An organization admin who is not the owner — the §3.6 negative control. */
let admin: Principal;
/** A member of `teamId` and of nothing else. */
let teamMember: Principal;

/** Headers for the org owner, acting in the home space. */
const owner = (spaceId = homeId): Headers => ({
  Cookie: ctx.cookie,
  "X-Org-Id": ctx.orgId,
  "X-Space-Id": spaceId,
});

/**
 * A session with an org role, an optional preset in one space, and its own
 * personal space resolved through the route that repairs it — which is how a
 * real recipient's space comes to exist.
 */
async function principal(opts: {
  orgRole: "admin" | "member" | "guest";
  space?: { id: string; preset: "builder" | "viewer" | "operator" };
}): Promise<Principal> {
  const user = await createTestUser();
  await addOrgMember(ctx.orgId, user.id, opts.orgRole);
  if (opts.space) {
    await seedSpaceMember({
      spaceId: opts.space.id,
      userId: user.id,
      presetRole: opts.space.preset,
    });
  }
  const listed = await app.request("/api/spaces", {
    headers: { Cookie: user.cookie, "X-Org-Id": ctx.orgId },
  });
  expect(listed.status, await listed.clone().text()).toBe(200);
  const spaces = (await listed.json()) as { data: { id: string; personal: boolean }[] };
  const own = spaces.data.find((space) => space.personal);
  expect(own).toBeDefined();
  return {
    userId: user.id,
    personalSpaceId: own!.id,
    headers: (spaceId = own!.id) => ({
      Cookie: user.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": spaceId,
    }),
  };
}

/** `PUT …/access` by the organization owner, choosing no space: how a package reaches a personal space. */
const offerToOrg = (
  packageId: string,
  reach: { all_team_spaces: boolean } = { all_team_spaces: true },
) =>
  app.request(`/api/packages/${packageId}/access`, {
    method: "PUT",
    headers: { ...owner(), "Content-Type": "application/json" },
    body: JSON.stringify({ ...reach, space_ids: [] }),
  });

/** `PUT …/access` reaching no space and choosing none, by the organization owner. */
const withdrawOffer = (packageId: string) => offerToOrg(packageId, { all_team_spaces: false });

/** `POST …/shares` into a space. */
const shareWithSpace = (headers: Headers, packageId: string, spaceId: string) =>
  app.request(`/api/packages/${packageId}/shares`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ spaceId }),
  });

const listShares = (headers: Headers, packageId: string) =>
  app.request(`/api/packages/${packageId}/shares`, { headers });

const revokeShare = (headers: Headers, packageId: string, target: string) =>
  app.request(`/api/packages/${packageId}/shares/${target}`, { method: "DELETE", headers });

/**
 * Take up an offer — which is ACTIVATING it, through the one activation door
 * (`POST /api/spaces/{id}/packages`). There is no accept route: in the
 * caller's own personal space ownership stands in for the activation grant, so
 * a guest reaches it with the `operator` preset alone.
 */
const takeUpOffer = (headers: Headers, packageId: string, spaceId?: string) =>
  app.request(`/api/spaces/${spaceId ?? headers["X-Space-Id"]}/packages`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ packageId }),
  });

/** Ids on the agents INDEX page — `GET /api/agents`, read from one space. */
async function agentIndexIds(headers: Headers): Promise<string[]> {
  const res = await app.request("/api/agents", { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { data: { id: string }[] }).data.map((agent) => agent.id);
}

/** One placement cell of a library row. */
interface LibraryPlacement {
  space_id: string;
  via: "home" | "shared" | "system" | "organization";
  state: "active" | "inactive" | "none";
  shared_by: { user_id: string; name: string } | null;
}

/** The current space's library view — a map of placements. */
async function library(headers: Headers): Promise<{
  packages: Record<string, { id: string; placements: LibraryPlacement[] }[]>;
}> {
  const res = await app.request(`/api/spaces/${headers["X-Space-Id"]}/library`, {
    headers: { Cookie: headers.Cookie!, "X-Org-Id": headers["X-Org-Id"]! },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as never;
}

/** Publish a version and move the `latest` dist-tag onto it. */
async function publish(packageId: string, version: string): Promise<number> {
  const pkg = await getDbRow(packages, eq(packages.id, packageId));
  const manifest = { ...asRecord(pkg.draftManifest), name: packageId, version, type: pkg.type };
  const zip = buildMinimalZip(
    manifest,
    pkg.draftContent ?? "",
    pkg.type === "skill" ? "SKILL.md" : "prompt.md",
  );
  await uploadPackageZip(packageId, version, zip);
  const row = await seedPackageVersion({
    packageId,
    version,
    manifest,
    integrity: computeIntegrity(zip),
    artifactSize: zip.byteLength,
  });
  await db
    .insert(packageDistTags)
    .values({ packageId, tag: "latest", versionId: row.id })
    .onConflictDoUpdate({
      target: [packageDistTags.packageId, packageDistTags.tag],
      set: { versionId: row.id, updatedAt: new Date() },
    });
  return row.id;
}

/** Is the package ACTIVE in `spaceId` — a placement row that says `enabled`? */
async function activeIn(spaceId: string, packageId: string): Promise<boolean> {
  const rows = await db
    .select({ enabled: spacePackages.enabled })
    .from(spacePackages)
    .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, packageId)));
  return rows[0]?.enabled === true;
}

/** The activation verdict itself, which an offer decides where the space holds no row. */
const activeByRule = (spaceId: string, packageId: string) =>
  isPackageActiveHere({ orgId: ctx.orgId, spaceId }, packageId);

/** The `space_packages` rows placing `packageId` anywhere but `homeSpaceId`. */
const placementsOutside = (packageId: string, homeSpaceId: string) =>
  db
    .select()
    .from(spacePackages)
    .where(and(eq(spacePackages.packageId, packageId), ne(spacePackages.spaceId, homeSpaceId)));

/** The placement this library row carries for `spaceId`, if any. */
const placementIn = (
  row: { placements: LibraryPlacement[] } | undefined,
  spaceId: string,
): LibraryPlacement | undefined => row?.placements.find((p) => p.space_id === spaceId);

/** Flip the organization's copy key. */
async function setRestrictCopy(value: boolean): Promise<void> {
  await db
    .update(organizations)
    .set({
      orgSettings: sql`COALESCE(${organizations.orgSettings}, '{}'::jsonb) || ${JSON.stringify({ restrict_package_copy: value })}::jsonb`,
    })
    .where(eq(organizations.id, ctx.orgId));
}

// One run launches (the positive control of the execution gate), so the
// orchestrator is the inert one rather than Docker.
beforeAll(() => {
  _setOrchestratorForTesting(createFakeOrchestrator());
});

afterAll(() => {
  _setOrchestratorForTesting(null);
});

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "shares" });
  homeId = (await seedSpace({ orgId: ctx.orgId, name: "Home", visibility: "closed" })).id;
  teamId = (await seedSpace({ orgId: ctx.orgId, name: "Team", visibility: "closed" })).id;
  openId = (await seedSpace({ orgId: ctx.orgId, name: "Open", visibility: "open" })).id;

  await seedPackage({
    id: AGENT,
    orgId: ctx.orgId,
    type: "agent",
    homeSpaceId: homeId,
    createdBy: ctx.user.id,
    draftManifest: { name: AGENT, version: "0.1.0", type: "agent", description: "Shared worker" },
    draftContent: "Do the thing.",
  });
  await seedSpacePackage(homeId, AGENT);
  await seedPackage({
    id: SKILL,
    orgId: ctx.orgId,
    type: "skill",
    homeSpaceId: homeId,
    createdBy: ctx.user.id,
    draftManifest: { name: SKILL, version: "0.1.0", type: "skill", description: "A skill" },
    draftContent: "---\nname: helper\ndescription: A skill\n---\n\nbody",
  });
  await seedDefaultOrgModel(ctx);
  // Both fixtures carry a published version, because EVERY offer needs one:
  // outside its home a package runs its latest published version, so
  // `POST …/shares` refuses a package with nothing published
  // (`package_has_no_version`), whatever the target. A draft-only fixture would
  // make every share in this suite a 409.
  await publish(AGENT, "0.1.0");
  await publish(SKILL, "0.1.0");

  author = await principal({ orgRole: "member", space: { id: homeId, preset: "builder" } });
  viewer = await principal({ orgRole: "member", space: { id: homeId, preset: "viewer" } });
  recipient = await principal({ orgRole: "member" });
  guest = await principal({ orgRole: "guest" });
  admin = await principal({ orgRole: "admin" });
  teamMember = await principal({ orgRole: "member", space: { id: teamId, preset: "operator" } });
  // A personal space derives what is active in a team space where its owner runs agents and reads it.
  for (const who of [viewer, recipient, guest]) {
    await seedSpaceMember({ spaceId: openId, userId: who.userId, presetRole: "operator" });
  }
});

describe("authority — `<type>:share` in the home space", () => {
  it("lets the home's builder share", async () => {
    const res = await shareWithSpace(author.headers(homeId), AGENT, openId);
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as {
      object: string;
      spaceId: string;
      space_name: string;
    };
    expect(body.object).toBe("package_share");
    expect([body.spaceId, body.space_name]).toEqual([openId, "Open"]);
  });

  it("refuses the home's viewer with 403", async () => {
    await expectProblem(await shareWithSpace(viewer.headers(homeId), AGENT, openId), 403);
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
  });

  it("refuses a caller who cannot reach the package with 404, not 403", async () => {
    // `teamMember` reads nothing in the home and the package is installed
    // nowhere they read — the id must not be confirmed to exist.
    await expectProblem(await shareWithSpace(teamMember.headers(teamId), AGENT, openId), 404);
  });

  it("refuses an API key: `share` is not a grantable scope", async () => {
    // Two barriers, and the first one is the mint. `agents:share` is absent
    // from the API-key allowlist, so a key asking for it is a 400 — there is no
    // key in existence that could reach the route.
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: homeId,
      createdBy: ctx.user.id,
      scopes: ["agents:read", "agents:write", "agents:configure"],
    });
    const res = await app.request(`/api/packages/${AGENT}/shares`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ spaceId: teamId }),
    });
    await expectProblem(res, 403);

    const minted = await app.request("/api/api-keys", {
      method: "POST",
      headers: { ...owner(), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "sharer", scopes: ["agents:share"] }),
    });
    await expectProblem(minted, 400, { code: "invalid_request" });
  });

  it("refuses a malformed `spaceId` with 400, not the 404 an unreachable space gets", async () => {
    // A retired `app_` spelling resolves to no space. Without the shape check
    // the route reports it as "space not found", which reads as a permission
    // problem and sends the caller looking in the wrong place.
    await expectRejectedField(
      await shareWithSpace(author.headers(homeId), AGENT, "app_legacy"),
      "spaceId",
    );
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
  });

  it("refuses a revoke target that is no space id with 400, not a 404", async () => {
    // The path names a space id and nothing else: a malformed one, or a user id,
    // is a bad id and not a missing placement.
    for (const target of ["spc_nope", recipient.userId]) {
      await expectProblem(await revokeShare(author.headers(homeId), AGENT, target), 400, {
        code: "invalid_request",
        param: "spaceId",
      });
    }
  });

  it("refuses a body with an unknown key", async () => {
    await expectRejectedField(
      await app.request(`/api/packages/${AGENT}/shares`, {
        method: "POST",
        headers: { ...author.headers(homeId), "Content-Type": "application/json" },
        body: JSON.stringify({ spaceId: openId, note: "hi" }),
      }),
      "note",
    );
    // A person is no share target, and the retired `target` envelope is gone: the body names a
    // space and nothing else.
    for (const body of [
      { user_id: recipient.userId },
      { target: { kind: "space", spaceId: openId } },
    ]) {
      await expectProblem(
        await app.request(`/api/packages/${AGENT}/shares`, {
          method: "POST",
          headers: { ...author.headers(homeId), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        400,
      );
    }
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
  });

  it("refuses a personal space id as a target with 400, and writes nothing", async () => {
    // The sharer's own personal space is reachable by id; a share never lands there.
    const refused = await expectProblem(
      await shareWithSpace(author.headers(homeId), AGENT, author.personalSpaceId),
      400,
      { code: "validation_failed" },
    );
    expect(refused.errors).toMatchObject([{ field: "spaceId", code: "personal_space" }]);
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
  });

  describe("a share needs something published", () => {
    /** Strip the `latest` dist-tag: the package keeps its rows, loses its pin. */
    const unpublish = (packageId: string) =>
      db.delete(packageDistTags).where(eq(packageDistTags.packageId, packageId));

    it("takes the same share once a version exists", async () => {
      await unpublish(AGENT);
      await expectProblem(await shareWithSpace(owner(), AGENT, teamId), 409, {
        code: "package_has_no_version",
      });
      await publish(AGENT, "0.2.0");
      expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    });

    it("refuses a `space` target for the same reason — the rule has one half now", async () => {
      // Every space but the home runs the latest published version, so a share
      // with nothing published shares nothing wherever it points. The org owner is
      // the sharer because the sharer must also REACH the destination, and the
      // home's builder is not a member of the team space.
      await unpublish(AGENT);
      await expectProblem(await shareWithSpace(owner(), AGENT, teamId), 409, {
        code: "package_has_no_version",
      });
      expect(await placementsOutside(AGENT, homeId)).toEqual([]);

      await publish(AGENT, "0.2.0");
      expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    });

    it("answers the AUTHORITY refusal first: a viewer gets 403, not 409", async () => {
      await unpublish(AGENT);
      await expectProblem(await shareWithSpace(viewer.headers(homeId), AGENT, openId), 403);
    });
  });

  it("refuses sharing a package with its own home (409)", async () => {
    await expectProblem(await shareWithSpace(author.headers(homeId), AGENT, homeId), 409, {
      code: "share_target_is_home",
    });
  });

  it("is idempotent — the same pair twice is one row and one audit event", async () => {
    expect((await shareWithSpace(author.headers(homeId), AGENT, openId)).status).toBe(201);
    expect((await shareWithSpace(author.headers(homeId), AGENT, openId)).status).toBe(201);
    expect(await placementsOutside(AGENT, homeId)).toHaveLength(1);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.space_entered"));
    expect(events).toHaveLength(1);
  });

  it("renders a target as its space id and name", async () => {
    await shareWithSpace(author.headers(homeId), AGENT, openId);
    const res = await listShares(author.headers(homeId), AGENT);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as {
      data: { spaceId: string; space_name: string; shared_by: { user_id: string } | null }[];
    };
    expect(body.data).toHaveLength(1);
    const [entry] = body.data;
    expect([entry!.spaceId, entry!.space_name]).toEqual([openId, "Open"]);
    expect(entry!.shared_by?.user_id).toBe(author.userId);
  });

  it("lists only the placements the caller can name, as `access.space_ids` does", async () => {
    // The owner places the package in a closed team space the home's builder is no member of.
    expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    expect((await shareWithSpace(owner(), AGENT, openId)).status).toBe(201);
    const idsFor = async (headers: Headers) =>
      (
        (await (await listShares(headers, AGENT)).json()) as { data: { spaceId: string }[] }
      ).data.map((entry) => entry.spaceId);
    expect((await idsFor(owner())).toSorted()).toEqual([openId, teamId].toSorted());
    expect(await idsFor(author.headers(homeId))).toEqual([openId]);
  });

  it("reports whether each target has switched the package on", async () => {
    await shareWithSpace(author.headers(homeId), AGENT, openId);
    const enabledOf = async () =>
      (
        (await (await listShares(author.headers(homeId), AGENT)).json()) as {
          data: { enabled: boolean }[];
        }
      ).data.map((entry) => entry.enabled);

    // Shared by a builder who may not activate there: placed, not switched on.
    expect(await enabledOf()).toEqual([false]);

    const activated = await takeUpOffer(owner(openId), AGENT, openId);
    expect(activated.status, await activated.clone().text()).toBe(201);
    expect(await enabledOf()).toEqual([true]);
  });

  it("stops naming a sharer who has LEFT the organization", async () => {
    // Same rule as the library map, same reason: the account survives a
    // membership revocation (a `user` row is multi-org), so nothing clears
    // `shared_by` — and this listing is read by everyone who can reach the
    // package. The membership is part of the JOIN, so the name is never loaded
    // rather than being filtered out after the fact.
    await shareWithSpace(author.headers(homeId), AGENT, openId);
    const named = (await (await listShares(owner(), AGENT)).json()) as {
      data: { shared_by: { user_id: string } | null }[];
    };
    expect(named.data[0]!.shared_by?.user_id).toBe(author.userId);

    await db
      .delete(organizationMembers)
      .where(
        and(
          eq(organizationMembers.orgId, ctx.orgId),
          eq(organizationMembers.userId, author.userId),
        ),
      );

    const anonymous = (await (await listShares(owner(), AGENT)).json()) as {
      data: { spaceId: string; space_name: string; shared_by: { user_id: string } | null }[];
    };
    // The share still stands, and its target is still named — only the sharer
    // is withheld.
    expect(anonymous.data).toHaveLength(1);
    expect(anonymous.data[0]!.spaceId).toBe(openId);
    expect(anonymous.data[0]!.shared_by).toBeNull();
  });

  it("records the SPACE in the audit trail of a share and of its withdrawal", async () => {
    // Called from the home: the events still belong to the target, as `PUT …/access` records them.
    expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    const entered = await getDbRow(auditEvents, eq(auditEvents.action, "package.space_entered"));
    expect(entered.after).toEqual({ spaceId: teamId });
    expect(entered.spaceId).toBe(teamId);
    const changed = await getDbRow(auditEvents, eq(auditEvents.action, "package.access_changed"));
    expect(changed.spaceId).toBe(homeId);
    expect(changed.after).toMatchObject({ enteredSpaceIds: [teamId], leftSpaceIds: [] });
    const activated = await getDbRow(auditEvents, eq(auditEvents.action, "package.activated"));
    expect(activated.spaceId).toBe(teamId);

    expect((await revokeShare(owner(), AGENT, teamId)).status).toBe(204);
    const left = await getDbRow(auditEvents, eq(auditEvents.action, "package.space_left"));
    expect(left.after).toEqual({ spaceId: teamId });
    expect(left.spaceId).toBe(teamId);
    const unshared = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "package.access_changed"))
      .orderBy(desc(auditEvents.createdAt));
    expect(unshared[0]!.after).toMatchObject({ leftSpaceIds: [teamId], authority: "home" });
    expect(unshared[0]!.spaceId).toBe(homeId);
  });
});

describe("an offer a space switched off is not activated there", () => {
  const switchOff = (who: Principal) =>
    app.request(`/api/spaces/${who.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: who.headers(),
    });

  // The offer activates every space it reaches; the recipient and the guest opted out, which is
  // the one way a package offered to them is placed in their space and off.
  beforeEach(async () => {
    const offered = await offerToOrg(AGENT);
    expect(offered.status, await offered.clone().text()).toBe(200);
    for (const who of [recipient, guest]) {
      const off = await switchOff(who);
      expect(off.status, await off.clone().text()).toBe(204);
    }
  });

  it("is active with no row in a space that said nothing", async () => {
    expect(await activeByRule(viewer.personalSpaceId, AGENT)).toBe(true);
    expect(await agentIndexIds(viewer.headers())).toContain(AGENT);
    await assertDbMissing(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, viewer.personalSpaceId))!,
    );
  });

  /**
   * The launch route, from the recipient's own space. NO selector: a recipient
   * cannot write the package, so `version=draft` is a 403 for them and the
   * published `latest` is the only thing they can run (plan decisions 3 and 4).
   */
  const runAsRecipient = (who: Principal) =>
    app.request(`/api/agents/${AGENT}/run`, {
      method: "POST",
      headers: { ...who.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

  it("shows the offer as an INACTIVE placement in the recipient's library", async () => {
    // A placement the recipient has not switched on is not a section of its
    // own: it is the package's own row, with a placement in the recipient's
    // space saying `via: "organization"` and `state: "inactive"` (the owner's
    // opt-out) — one row, one switch, one act. Nobody placed it, so it
    // names no sharer.
    const lib = await library(recipient.headers());
    const row = lib.packages.agent?.find((entry) => entry.id === AGENT);
    expect(row).toBeDefined();
    const placement = placementIn(row, recipient.personalSpaceId);
    expect(placement).toMatchObject({ via: "organization", state: "inactive" });
    expect(placement!.shared_by).toBeNull();

    const detail = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: recipient.headers(),
    });
    expect(detail.status, await detail.clone().text()).toBe(200);
  });

  it("puts the offer in the recipient's LIBRARY, not on their agents index", async () => {
    // An offer is something the recipient HOLDS, not something they can launch,
    // so it belongs to the page that answers "what is placed here, and in what
    // state" — the library, where `state: "inactive"` renders next to the
    // switch that turns it on. The index answers the other
    // question and must not show a row whose launch control would 404.
    expect(await agentIndexIds(recipient.headers())).not.toContain(AGENT);
    expect(
      placementIn(
        (await library(recipient.headers())).packages.agent?.find((row) => row.id === AGENT),
        recipient.personalSpaceId,
      ),
    ).toMatchObject({ via: "organization", state: "inactive" });

    // Taking it up is what puts it on the index — the positive control that
    // separates "not yet activated" from "refused for some other reason".
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    expect(await agentIndexIds(recipient.headers())).toContain(AGENT);
  });

  it("refuses the run until the recipient activates it", async () => {
    await expectProblem(await runAsRecipient(recipient), 404);

    const installed = await takeUpOffer(recipient.headers(), AGENT);
    expect(installed.status, await installed.clone().text()).toBe(201);

    const launched = await runAsRecipient(recipient);
    expect(launched.status, await launched.clone().text()).toBe(201);
    await waitForRunPipelineSettled();
  });

  it("refuses `version=draft` to the recipient — the draft is the author's", async () => {
    // THE negative control for plan decision 4: before it, this same call from
    // this same principal launched the author's uncommitted working copy with
    // the recipient's credentials.
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    const drafted = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...recipient.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    await expectProblem(drafted, 403, { code: "draft_not_writable" });
    expect(await db.select().from(runs).where(eq(runs.packageId, AGENT))).toHaveLength(0);
  });

  it("follows `latest`: the author publishes, the recipient's next run executes it", async () => {
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);

    const first = await runAsRecipient(recipient);
    expect(first.status, await first.clone().text()).toBe(201);
    expect(await first.json()).toMatchObject({ version_ref: "0.1.0" });
    await waitForRunPipelineSettled();

    await publish(AGENT, "0.2.0");

    // THE reversal this lot performs: the author's publish IS the rollout. The
    // recipient's installation carries no version, so the very next launch —
    // manual and scheduled alike — runs what was just published. Under the pin
    // this assertion read `0.1.0` and the recipient could not take a fix.
    const second = await runAsRecipient(recipient);
    expect(second.status, await second.clone().text()).toBe(201);
    expect(await second.json()).toMatchObject({ version_ref: "0.2.0" });
    await waitForRunPipelineSettled();

    const schedule = await seedSchedule({
      orgId: ctx.orgId,
      spaceId: recipient.personalSpaceId,
      packageId: AGENT,
      userId: recipient.userId,
    });
    await triggerScheduledRun(schedule.id);
    await waitForRunPipelineSettled();
    const scheduled = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.versionRef).toBe("0.2.0");

    // …and the detail page shows the recipient the package, not a photograph
    // of it: the published manifest of 0.2.0, with no `version_pin` member at
    // all on the wire.
    const detail = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: recipient.headers(),
    });
    expect(detail.status).toBe(200);
    const dto = (await detail.json()) as Record<string, unknown>;
    expect(dto).not.toHaveProperty("version_pin");
    expect(dto.version).toBe("0.2.0");
  });

  it("never replaces an unavailable published archive with the author's current prompt", async () => {
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    await loseVersionArchive(AGENT, "0.1.0");
    await db
      .update(packages)
      .set({ draftContent: "Unpublished replacement" })
      .where(eq(packages.id, AGENT));
    const response = await app.request(`/api/agents/${AGENT}/run`, {
      method: "POST",
      headers: recipient.headers(),
    });
    await expectProblem(response, 422, { code: "version_artifact_unavailable" });
    expect(await db.select().from(runs).where(eq(runs.packageId, AGENT))).toHaveLength(0);
  });

  it("configures the PUBLISHED input schema, and never reads the author's draft", async () => {
    // What the recipient configures has to be what they run. They run the
    // latest PUBLISHED version, so the input schema the settings route
    // validates against is that version's — not the author's working copy,
    // which they have no authority over and, since decision 4, no read of.
    const row = await getDbRow(packages, eq(packages.id, AGENT));
    await db
      .update(packages)
      .set({
        draftManifest: {
          ...asRecord(row.draftManifest),
          input: { schema: { type: "object", properties: { published: { type: "string" } } } },
        },
      })
      .where(eq(packages.id, AGENT));
    await publish(AGENT, "0.2.0");
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    // The author moves on: the draft loses the field and gains a new prompt.
    await db
      .update(packages)
      .set({ draftManifest: row.draftManifest, draftContent: "Current authoring" })
      .where(eq(packages.id, AGENT));

    const settings = await app.request(`/api/agents/${AGENT}/input-settings`, {
      method: "PUT",
      headers: { ...recipient.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ values: { published: "keep me" }, locked_fields: [] }),
    });
    expect(settings.status, await settings.clone().text()).toBe(200);

    const installed = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: recipient.headers(),
    });
    const dto = await installed.json();
    expect(dto).toHaveProperty("input.schema.properties.published", { type: "string" });
    expect(dto).toHaveProperty("input.values", { published: "keep me" });
    // The draft is not theirs to read, explicitly asked for or not.
    expect(dto).not.toHaveProperty("prompt", "Current authoring");
    await expectProblem(
      await app.request(`/api/packages/agents/${AGENT}?version=draft`, {
        headers: recipient.headers(),
      }),
      403,
      { code: "draft_not_writable" },
    );
  });

  it("lets the author delete a published version the recipient was running", async () => {
    // No placement names a version, so nothing is ever "in use" and a version
    // delete is never refused on that ground. What the recipient runs after the
    // delete is whatever `latest` points at — the dist-tag is reassigned by the
    // delete itself.
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    await publish(AGENT, "0.2.0");
    const removed = await app.request(`/api/packages/agents/${AGENT}/versions/0.1.0`, {
      method: "DELETE",
      headers: author.headers(homeId),
    });
    expect(removed.status, await removed.clone().text()).toBe(204);

    const launched = await runAsRecipient(recipient);
    expect(launched.status, await launched.clone().text()).toBe(201);
    expect(await launched.json()).toMatchObject({ version_ref: "0.2.0" });
    await waitForRunPipelineSettled();
  });

  it("changes the placement's STATE when the offer is taken up, and keeps one row", async () => {
    // The placement and the activation are the same row throughout: only
    // `state` moves, `inactive` → `active`. Two rows with two buttons for one act is the
    // duplicate this pin exists to catch.
    const before = await library(recipient.headers());
    const beforeRows = before.packages.agent?.filter((entry) => entry.id === AGENT) ?? [];
    expect(beforeRows).toHaveLength(1);
    expect(placementIn(beforeRows[0], recipient.personalSpaceId)?.state).toBe("inactive");

    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    const after = await library(recipient.headers());
    const afterRows = after.packages.agent?.filter((entry) => entry.id === AGENT) ?? [];
    expect(afterRows).toHaveLength(1);
    expect(placementIn(afterRows[0], recipient.personalSpaceId)?.state).toBe("active");
    expect(placementIn(afterRows[0], recipient.personalSpaceId)?.via).toBe("organization");
  });

  it("has no `shared` section in either library shape", async () => {
    // A placement switched off is `state: "inactive"`, on the package's own row.
    // Neither shape carries a section of its own for it — ABSENT, not empty.
    const res = await app.request("/api/library", { headers: owner() });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["object", "packages", "spaces"]);

    const space = await app.request(`/api/spaces/${recipient.personalSpaceId}/library`, {
      headers: recipient.headers(),
    });
    expect(space.status, await space.clone().text()).toBe(200);
    expect(Object.keys((await space.json()) as object).sort()).toEqual([
      "object",
      "packages",
      "spaces",
    ]);
  });

  it("withdrawing the offer leaves the personal spaces inactive", async () => {
    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    const withdrawn = await withdrawOffer(AGENT);
    expect(withdrawn.status, await withdrawn.clone().text()).toBe(200);
    // The personal space reached nothing through a team any more: its row is the owner's
    // decision, kept inert.
    expect(await activeByRule(recipient.personalSpaceId, AGENT)).toBe(false);
    expect(
      await db
        .select()
        .from(spacePackages)
        .where(
          and(
            eq(spacePackages.spaceId, recipient.personalSpaceId),
            eq(spacePackages.packageId, AGENT),
          ),
        ),
    ).toHaveLength(1);
    // …and the recipient is back to not being able to run it.
    await expectProblem(await runAsRecipient(recipient), 404);
  });

  it("answers 404 on a revoke of a target that holds no share, and 409 while the team axis covers it", async () => {
    await expectProblem(await revokeShare(author.headers(homeId), AGENT, teamId), 409, {
      code: "space_covered_by_axis",
    });
    expect((await withdrawOffer(AGENT)).status).toBe(200);
    await expectProblem(await revokeShare(author.headers(homeId), AGENT, teamId), 404);
  });

  it("keeps every route that needs the INSTALLATION shut until it is installed", async () => {
    // The launch route above is one of them; `POST …/schedules` is the other
    // half of "offered is not activated", and it resolves the agent through the
    // installation too (`requireAgent`). An offer must not arm a cron.
    const schedule = () =>
      app.request(`/api/agents/${AGENT}/schedules`, {
        method: "POST",
        headers: { ...recipient.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *" }),
      });
    await expectProblem(await schedule(), 404);

    expect((await takeUpOffer(recipient.headers(), AGENT)).status).toBe(201);
    const created = await schedule();
    expect(created.status, await created.clone().text()).toBe(201);
  });

  it("lets a GUEST activate it in their own space — ownership stands in for the grant", async () => {
    // An external invited as a guest sees EXACTLY ONE agent after the offer,
    // and nothing else in the library. So the assertion is on the library's shape
    // and not only on the row — a guest who could see a second package would
    // pass a row check just as well. The `operator` preset a guest holds in
    // their own space carries none of `agents:configure` / `<type>:write`; what
    // authorizes the activation is that the space is theirs.
    const before = await library(guest.headers());
    // ONE row, one placement, offered and switched off. Nothing else is
    // in the library: not one other package, of any type.
    expect(Object.values(before.packages).flat()).toHaveLength(1);
    expect(before.packages.agent?.map((entry) => entry.id)).toEqual([AGENT]);
    expect(placementIn(before.packages.agent?.[0], guest.personalSpaceId)).toMatchObject({
      via: "organization",
      state: "inactive",
    });
    expect(await activeIn(guest.personalSpaceId, AGENT)).toBe(false);

    const activated = await takeUpOffer(guest.headers(), AGENT);
    expect(activated.status, await activated.clone().text()).toBe(201);
    expect(await activeIn(guest.personalSpaceId, AGENT)).toBe(true);

    // Taken up, the SAME row changes state. That move is the whole observable
    // difference — no row appears, none disappears.
    const after = await library(guest.headers());
    expect(Object.values(after.packages).flat()).toHaveLength(1);
    expect(placementIn(after.packages.agent?.[0], guest.personalSpaceId)).toMatchObject({
      via: "organization",
      state: "active",
    });
  });

  it("answers 200 rather than 409 when the guest activates twice", async () => {
    // Asking for a state the system is already in is not an error. Before the
    // two doors this was `409 already_installed`, which made "make sure it is
    // on" a call a client had to special-case.
    expect((await takeUpOffer(guest.headers(), AGENT)).status).toBe(201);
    const again = await takeUpOffer(guest.headers(), AGENT);
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await again.json()).toMatchObject({ object: "space_package", enabled: true });
  });

  it("lets that guest DEACTIVATE and reactivate it at home, but not reconfigure it", async () => {
    // Activation has its own pair of doors, and the ownership exemption covers
    // both — a guest who could take up an offer can put it back down. `PUT` is
    // `configure` alone: it spends the organization's LLM budget, and ownership
    // does not waive it. Deactivating KEEPS the row and its settings, which is
    // what makes putting a package down cheap.
    expect((await takeUpOffer(guest.headers(), AGENT)).status).toBe(201);

    const off = await app.request(`/api/spaces/${guest.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: guest.headers(),
    });
    expect(off.status, await off.clone().text()).toBe(204);
    expect(await activeIn(guest.personalSpaceId, AGENT)).toBe(false);
    // The row survives — deactivating is not a delete.
    await getDbRow(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, guest.personalSpaceId))!,
    );

    // 201 again: the status says what the CALL did, not whether a row was
    // created. This one turned the package back on.
    const back = await takeUpOffer(guest.headers(), AGENT);
    expect(back.status, await back.clone().text()).toBe(201);
    expect(await activeIn(guest.personalSpaceId, AGENT)).toBe(true);

    // `configure` is NOT waived by ownership, and `enabled` is no longer a
    // field of this body at all — sending it is a 400 from `.strict()`.
    const patch = (body: Record<string, unknown>) =>
      app.request(`/api/spaces/${guest.personalSpaceId}/packages/${AGENT}`, {
        method: "PATCH",
        headers: { ...guest.headers(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    await expectProblem(await patch({ modelId: null }), 403);
  });

  it("checks the offer INSIDE the transaction that activates — a withdrawn offer cannot be taken up", async () => {
    // The check sits next to the insert it authorizes, so that a withdrawal
    // committing between the two cannot leave a placement the offer no longer
    // backs. Racing the two is not reproducible in-process; what is asserted is
    // the property the single transaction guarantees — after the withdrawal,
    // the activation finds no offer and writes nothing.
    expect((await withdrawOffer(AGENT)).status).toBe(200);
    // Nothing reaches the recipient any more: the package is not even readable to them.
    await expectProblem(await takeUpOffer(recipient.headers(), AGENT), 404);
    expect(await activeByRule(recipient.personalSpaceId, AGENT)).toBe(false);
  });
});

describe("a personal space takes only the offer", () => {
  const CATALOGUE = "@system/catalogue-service";

  beforeEach(async () => {
    // A catalogue integration the deployment ships but does not run by default
    // (not in `SYSTEM_INTEGRATIONS`), and one an organization team publishes.
    await seedPackage({ id: CATALOGUE, orgId: null, type: "integration", source: "system" });
  });

  it("takes a catalogue integration in a personal space as a decision, never a share", async () => {
    const res = await takeUpOffer(recipient.headers(), CATALOGUE);
    expect(res.status, await res.clone().text()).toBe(201);
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(
        and(
          eq(spacePackages.spaceId, recipient.personalSpaceId),
          eq(spacePackages.packageId, CATALOGUE),
        ),
      );
    expect(row).toMatchObject({ placedByOffer: true, sharedBy: null });
  });

  it("takes the same integration in a team space from its admin", async () => {
    const res = await takeUpOffer(owner(teamId), CATALOGUE, teamId);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await activeIn(teamId, CATALOGUE)).toBe(true);
  });

  it("takes the catalogue integration once the organization offers it", async () => {
    expect((await offerToOrg(CATALOGUE)).status).toBe(200);
    expect(await activeByRule(recipient.personalSpaceId, CATALOGUE)).toBe(true);
    // Already on: the door answers 200 and records the decision as an offer row.
    expect((await takeUpOffer(recipient.headers(), CATALOGUE)).status).toBe(200);
  });

  it("is active in the personal space of a member who runs agents in a team space and reads it there, and in no other", async () => {
    expect((await offerToOrg(CATALOGUE)).status).toBe(200);
    expect(await activeByRule(recipient.personalSpaceId, CATALOGUE)).toBe(true);
    // A guest holds no role in any team space but the ones it is given.
    const outsider = await principal({ orgRole: "guest" });
    expect(await activeByRule(outsider.personalSpaceId, CATALOGUE)).toBe(false);

    // A runner reads a team's integrations and none of its agents.
    expect((await offerToOrg(AGENT)).status).toBe(200);
    const runner = await principal({ orgRole: "guest" });
    await seedSpaceMember({ spaceId: openId, userId: runner.userId, presetRole: "runner" });
    expect(await activeByRule(runner.personalSpaceId, CATALOGUE)).toBe(true);
    expect(await activeByRule(runner.personalSpaceId, AGENT)).toBe(false);
    expect(await activeByRule(recipient.personalSpaceId, AGENT)).toBe(true);
  });

  it("takes a package homed in the personal space itself", async () => {
    await seedPackage({
      id: PRIVATE_AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: author.personalSpaceId,
      createdBy: author.userId,
      draftManifest: { name: PRIVATE_AGENT, version: "0.1.0", type: "agent" },
      draftContent: "Private.",
    });
    const res = await takeUpOffer(author.headers(), PRIVATE_AGENT);
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("reaches the package of a sharer's team space in their own personal space as a decision, never a share", async () => {
    const res = await takeUpOffer(author.headers(), AGENT);
    expect(res.status, await res.clone().text()).toBe(200);
    await assertDbMissing(
      spacePackages,
      and(
        eq(spacePackages.spaceId, author.personalSpaceId),
        eq(spacePackages.sharedBy, author.userId),
      )!,
    );
  });

  it("lets the owner switch off what no longer qualifies", async () => {
    expect((await offerToOrg(AGENT)).status).toBe(200);
    expect(await agentIndexIds(recipient.headers())).toContain(AGENT);
    const off = await app.request(`/api/spaces/${recipient.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: recipient.headers(),
    });
    expect(off.status, await off.clone().text()).toBe(204);
    expect(await agentIndexIds(recipient.headers())).not.toContain(AGENT);
  });

  it("answers 404 to a member who cannot even read the package nobody offered", async () => {
    await expectProblem(await takeUpOffer(teamMember.headers(), AGENT), 404);
  });

  it("lets an API key install only the ALREADY-PLACED — it never holds `share`", async () => {
    // A key is pinned to its space and `<type>:share` is not a grantable scope,
    // so the install route's share-creating branch is closed to it by
    // construction: it installs what its space is already placed, and answers
    // 404 for anything else. `teamId` is the key's space here — the AGENT is
    // homed in `homeId` and placed nowhere yet.
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: teamId,
      createdBy: ctx.user.id,
      scopes: ["agents:read", "agents:configure"],
    });
    const install = () =>
      app.request(`/api/spaces/${teamId}/packages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ packageId: AGENT }),
      });
    await expectProblem(await install(), 404);
    await assertDbMissing(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
    );

    // Once a principal who DOES hold `share` has placed it there switched off,
    // the same key switches it on.
    await seedPackageShare(teamId, AGENT, ctx.user.id);
    const placed = await install();
    expect(placed.status, await placed.clone().text()).toBe(201);
  });

  it("shows the library verdict `allowed` for an integration the organization offers", async () => {
    type Lib = Awaited<ReturnType<typeof library>>;
    const cell = (lib: Lib, id: string) =>
      (
        lib.packages.integration as
          { id: string; activation: { spaceId: string; activate: string }[] }[] | undefined
      )
        ?.find((row) => row.id === id)
        ?.activation.find((entry) => entry.spaceId === recipient.personalSpaceId)?.activate;
    expect((await offerToOrg(CATALOGUE)).status).toBe(200);
    expect(cell(await library(recipient.headers()), CATALOGUE)).toBe("allowed");
  });
});

describe("an offer whose version disappeared after it was made", () => {
  // The offer door refuses a package with nothing published, so this shape
  // survives for exactly one reason: the `latest` went away AFTER the offer.
  // The placement then names nothing to run, and the launch must say so rather
  // than fall back to the author's draft.
  it("stays active, then answers 404 `no_published_version` at launch — never the draft", async () => {
    expect((await offerToOrg(AGENT)).status).toBe(200);
    expect(await activeByRule(recipient.personalSpaceId, AGENT)).toBe(true);

    await db.delete(packageDistTags).where(eq(packageDistTags.packageId, AGENT));
    await db
      .update(packages)
      .set({ draftContent: "The author's working copy, which must not run here" })
      .where(eq(packages.id, AGENT));

    const launched = await app.request(`/api/agents/${AGENT}/run`, {
      method: "POST",
      headers: { ...recipient.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    await expectProblem(launched, 404, { code: "no_published_version" });
    expect(await db.select().from(runs).where(eq(runs.packageId, AGENT))).toHaveLength(0);
  });
});

describe("activating is the fourth door closed: it needs `share`, or a placement", () => {
  /** `POST /api/spaces/{id}/packages` — the one activation door. */
  const activate = (headers: Headers, spaceId: string, packageId = AGENT) =>
    app.request(`/api/spaces/${spaceId}/packages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ packageId }),
    });

  const sharesOf = async (packageId: string) =>
    (await placementsOutside(packageId, homeId)).map((row) => row.spaceId);

  it("creates the share alongside the placement for a caller who holds `share`", async () => {
    // The organization owner holds `share` in every space, so activating a
    // package that is placed NOWHERE in Team is the act of offering it there
    // and taking it up at once — one call, both rows, one transaction.
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
    const res = await activate(owner(teamId), teamId);
    expect(res.status, await res.clone().text()).toBe(201);

    expect(await sharesOf(AGENT)).toEqual([teamId]);
    await getDbRow(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
    );
    // …and BOTH acts are audited, each as itself: the audience changed, and
    // the package became active in Team.
    const changed = await getDbRow(auditEvents, eq(auditEvents.action, "package.access_changed"));
    expect(changed.spaceId).toBe(homeId);
    expect(changed.after).toMatchObject({ spaceIds: [teamId], enteredSpaceIds: [teamId] });
    const entered = await getDbRow(auditEvents, eq(auditEvents.action, "package.space_entered"));
    expect(entered).toMatchObject({ spaceId: teamId, after: { spaceId: teamId } });
    const activated = await getDbRow(auditEvents, eq(auditEvents.action, "package.activated"));
    expect(activated.after).toEqual({ spaceId: teamId });
  });

  it("refuses a builder of the target who holds no `share` in the package's home", async () => {
    // THE hole decision 1 closes. A builder of Team holds the activation grant
    // there and still cannot pull the home's package into Team, because the
    // audience is the HOME's to decide. Two shapes, and the difference is
    // whether they can SEE the package at all:
    //   - unreachable from Team → 404, so the id is not confirmed to exist;
    //   - reachable (the home offered it) but not theirs to hand on → 403,
    //     after `assertPackageShareAccess`.
    const teamBuilder = await principal({
      orgRole: "member",
      space: { id: teamId, preset: "builder" },
    });
    await expectProblem(await activate(teamBuilder.headers(teamId), teamId, AGENT), 404);
    await assertDbMissing(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
    );

    // Reachable now (placed in another space the builder reads) — but reading
    // is not sharing, and the home's `share` is what this builder does not hold.
    const reading = (await seedSpace({ orgId: ctx.orgId, name: "Reading", visibility: "closed" }))
      .id;
    await seedSpaceMember({ spaceId: reading, userId: teamBuilder.userId, presetRole: "viewer" });
    expect((await shareWithSpace(owner(), AGENT, reading)).status).toBe(201);
    await expectProblem(await activate(teamBuilder.headers(teamId), teamId, AGENT), 403);
    await assertDbMissing(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
    );
  });

  it("refuses 404 a package that EXISTS and the caller cannot reach", async () => {
    // Homed in somebody else's personal space: the row is there, and the
    // refusal must not say so — which is why the control below asserts the
    // author reaches the very same id.
    await seedPackage({
      id: PRIVATE_AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: author.personalSpaceId,
      createdBy: author.userId,
      draftManifest: { name: PRIVATE_AGENT, version: "0.1.0", type: "agent" },
      draftContent: "Private.",
    });
    const teamBuilder = await principal({
      orgRole: "member",
      space: { id: teamId, preset: "builder" },
    });
    await expectProblem(await activate(teamBuilder.headers(teamId), teamId, PRIVATE_AGENT), 404);
    const read = await app.request(`/api/packages/agents/${PRIVATE_AGENT}`, {
      headers: author.headers(),
    });
    expect(read.status, await read.clone().text()).toBe(200);
  });

  it("lets the owner of a personal space DEACTIVATE without any grant either", async () => {
    // The mirror of the activation exemption (§3.6): a guest holds the
    // `operator` preset in their own space, which carries no
    // `integrations:uninstall` and no `<type>:write`. Ownership is the
    // authorization, both ways.
    expect((await offerToOrg(AGENT)).status).toBe(200);
    expect((await takeUpOffer(guest.headers(), AGENT)).status).toBe(200);

    const removed = await app.request(`/api/spaces/${guest.personalSpaceId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: guest.headers(),
    });
    expect(removed.status, await removed.clone().text()).toBe(204);
    expect(await activeIn(guest.personalSpaceId, AGENT)).toBe(false);
    // The OFFER survives — only an organization owner or admin withdraws that. So
    // does the placement row itself: deactivating is not a delete.
    expect(await sharesOf(AGENT)).toEqual([guest.personalSpaceId]);
    await getDbRow(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, guest.personalSpaceId))!,
    );
  });

  it("keeps the per-space settings across a deactivate / reactivate round trip", async () => {
    // The reason the row is kept rather than deleted: a space that switches a
    // package off for a week must not lose the model it chose for it.
    expect((await activate(owner(teamId), teamId)).status).toBe(201);
    await db
      .update(spacePackages)
      .set({ modelId: "gpt-test" })
      .where(and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId)));

    const off = await app.request(`/api/spaces/${teamId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: owner(teamId),
    });
    expect(off.status, await off.clone().text()).toBe(204);
    expect(
      (
        await getDbRow(
          spacePackages,
          and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
        )
      ).modelId,
    ).toBe("gpt-test");

    // 201: this call turned the package back on. The body is the row the
    // transaction wrote, and it still carries the model the space chose.
    const back = await activate(owner(teamId), teamId);
    expect(back.status, await back.clone().text()).toBe(201);
    expect(await back.json()).toMatchObject({ enabled: true, modelId: "gpt-test" });

    // A SECOND activation changes nothing, and says so with 200.
    const again = await activate(owner(teamId), teamId);
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await again.json()).toMatchObject({ enabled: true, modelId: "gpt-test" });
  });

  it("takes the readability away from the space when the share is revoked", async () => {
    const teamBuilder = await principal({
      orgRole: "member",
      space: { id: teamId, preset: "builder" },
    });
    expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    // The owner may activate there, so the placement landed switched on and
    // the team's builder finds nothing left to do.
    expect((await activate(teamBuilder.headers(teamId), teamId)).status).toBe(200);
    const readable = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: teamMember.headers(teamId),
    });
    expect(readable.status, await readable.clone().text()).toBe(200);

    expect((await revokeShare(owner(), AGENT, teamId)).status).toBe(204);

    await expectProblem(
      await app.request(`/api/packages/agents/${AGENT}`, { headers: teamMember.headers(teamId) }),
      404,
    );
    // The revoke deletes the placement row: nothing places the package here
    // any more.
    await assertDbMissing(
      spacePackages,
      and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, teamId))!,
    );
  });
});

describe("sharing with a team space", () => {
  // The SHARER must reach the destination: `packageAccessSpaces` is what the
  // route looks the target up in, so a builder confined to the home cannot
  // offer the package to a closed space they are not in (404, tested below).
  // The organization owner reaches every team space, so they are the sharer here.
  it("shows the package to that space's members and to nobody else", async () => {
    expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);

    const lib = await library(teamMember.headers(teamId));
    expect(
      placementIn(
        lib.packages.agent?.find((e) => e.id === AGENT),
        teamId,
      ),
    ).toMatchObject({
      // The owner may activate in the team space, so the placement lands ON.
      via: "shared",
      state: "active",
    });
    const detail = await app.request(`/api/packages/agents/${AGENT}`, {
      headers: teamMember.headers(teamId),
    });
    expect(detail.status, await detail.clone().text()).toBe(200);

    // The recipient of nothing still sees nothing.
    const other = await library(recipient.headers());
    expect(other.packages.agent ?? []).toHaveLength(0);
  });

  it("refuses a destination the SHARER cannot reach (404)", async () => {
    await expectProblem(await shareWithSpace(author.headers(homeId), AGENT, teamId), 404);
  });

  it("reaches the space's per-type index page at once when the sharer may activate there", async () => {
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
    const indexIds = async () => {
      const res = await app.request("/api/packages/agents", {
        headers: teamMember.headers(teamId),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { data: { id: string }[] }).data.map((entry) => entry.id);
    };

    // The index is the set the space can launch. The owner holds the
    // activation grant in the team space, so the placement lands switched on.
    expect(await indexIds()).not.toContain(AGENT);
    expect((await shareWithSpace(owner(), AGENT, teamId)).status).toBe(201);
    expect(await indexIds()).toContain(AGENT);
  });
});

describe("nothing leaks about a personal space", () => {
  it("refuses a `space` target that is another member's personal space (404)", async () => {
    // The sharer knows the id here only because the fixture told them; over
    // the API it is never emitted. It must still be untargetable.
    await expectProblem(
      await shareWithSpace(author.headers(homeId), AGENT, recipient.personalSpaceId),
      404,
    );
    expect(await placementsOutside(AGENT, homeId)).toEqual([]);
  });

  it("lets an org admin READ a package homed in a personal space without reaching that space", async () => {
    await seedPackage({
      id: PRIVATE_AGENT,
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: author.personalSpaceId,
      createdBy: author.userId,
      draftManifest: { name: PRIVATE_AGENT, version: "0.1.0", type: "agent" },
      draftContent: "Private.",
    });
    // A share needs something to run, like every other share in this suite.
    await publish(PRIVATE_AGENT, "0.1.0");
    // The admin cannot see it at all to begin with.
    await expectProblem(
      await app.request(`/api/packages/agents/${PRIVATE_AGENT}`, { headers: admin.headers() }),
      404,
    );

    // The author shares it into an open team space, which the admin reaches.
    expect(
      (await shareWithSpace(author.headers(author.personalSpaceId), PRIVATE_AGENT, openId)).status,
    ).toBe(201);

    const res = await app.request(`/api/packages/agents/${PRIVATE_AGENT}`, {
      headers: admin.headers(openId),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const detail = (await res.json()) as {
      home_space_id: string | null;
      home_writable: boolean;
      home_shareable: boolean;
    };
    // Readable BECAUSE it was shared with them; the home stays invisible, and
    // with it every authority over the package (RBAC spec §3.6, §6.9).
    expect(detail.home_space_id).toBeNull();
    expect(detail.home_writable).toBe(false);
    expect(detail.home_shareable).toBe(false);

    // And the admin cannot re-share what they were merely given.
    await expectProblem(await shareWithSpace(admin.headers(openId), PRIVATE_AGENT, teamId), 403);
  });
});

describe("sharing a package does not displace its HOME", () => {
  // The regression: reading installations and shares as ONE set made a single
  // share turn the author's own package into a 404 on every route that asks
  // "may this caller see this id" — its versions, a fork of it, activating it
  // somewhere else. The HOME is a placement of its own and a read grant with
  // it (`placementGrantsRead`), so giving a package away adds an audience and
  // takes nothing back.
  beforeEach(async () => {
    // `SKILL` is homed in `homeId` and installed nowhere, so the share is the
    // only OTHER placement — the exact shape the regression needed.
    const side = await seedSpace({ orgId: ctx.orgId, name: "Side", visibility: "closed" });
    expect((await shareWithSpace(owner(), SKILL, side.id)).status).toBe(201);
  });

  it("keeps its version list readable from the home", async () => {
    const res = await app.request(`/api/packages/skills/${SKILL}/versions`, { headers: owner() });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("keeps it installable into a team space from the home", async () => {
    const res = await app.request(`/api/spaces/${teamId}/packages`, {
      method: "POST",
      headers: { ...owner(), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: SKILL }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("keeps it reachable by the fork route", async () => {
    // `forkPackage` refuses a source the organization already owns, so the
    // green path is a 400 and not a 201. What is asserted is that the refusal
    // is that one, and NOT the reachability 404 that runs before it.
    const res = await app.request(`/api/packages/${SKILL}/fork`, {
      method: "POST",
      headers: { ...owner(), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "helper-copy" }),
    });
    expect(res.status, await res.clone().text()).not.toBe(404);
  });

  it("still hides it from a member of neither space", async () => {
    await expectProblem(
      await app.request(`/api/packages/skills/${SKILL}`, { headers: teamMember.headers(teamId) }),
      404,
    );
  });
});

describe("copy control — `org_settings.restrict_package_copy`", () => {
  /**
   * The fork source is a SYSTEM package: `forkPackage` refuses a source the org
   * already owns ("You already own this package"), so an org-owned package can
   * never be forked WITHIN one organization at all. A system package is also
   * EXEMPT from the key, which is what these tests pin — the platform ships it
   * readable in every space of every organization, so there is no space that
   * owns it for a setting about copying out of one to protect.
   *
   * The key's live effect is therefore on DOWNLOAD (asserted below on the
   * organization's own agent) and on a CROSS-organization fork, which needs two
   * organizations and is out of this suite's fixture.
   */
  const SYSTEM_AGENT = "@appstrate/sys-worker";
  const SYSTEM_SKILL = "@appstrate/sys-helper";

  /** Fork into the caller's own personal space, where they hold `admin`. */
  const fork = (who: Principal, packageId = SYSTEM_AGENT) =>
    app.request(`/api/packages/${packageId}/fork`, {
      method: "POST",
      headers: { ...who.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ name: `copy-${who.userId.slice(-6).toLowerCase()}` }),
    });

  const download = (who: Principal, packageId: string, spaceId?: string) =>
    app.request(`/api/packages/${packageId}/0.1.0/download`, { headers: who.headers(spaceId) });

  /**
   * The THIRD copy door, and the widest: the whole agent plus every
   * dependency's files. Deliberately the PUBLISHED archive — `source=draft` has
   * a gate of its own (write authority over the agent), so a refusal on it
   * would be that rule and not the copy key this block is about.
   */
  const bundle = (who: Principal, packageId = AGENT, spaceId = homeId) =>
    app.request(`/api/agents/${packageId}/bundle`, { headers: who.headers(spaceId) });

  /** An on-screen read of the package's files — deliberately NOT a copy door. */
  const fileList = (who: Principal, packageId = AGENT, spaceId = homeId) =>
    app.request(`/api/packages/${packageId}/files`, { headers: who.headers(spaceId) });

  /** A published system package with its archive in storage — what a fork copies. */
  async function seedSystem(id: string, type: "agent" | "skill"): Promise<void> {
    const manifest = {
      name: id,
      version: "0.1.0",
      type,
      schema_version: "0.1",
      description: "A system package",
    };
    const content =
      type === "skill" ? "---\nname: sys-helper\ndescription: d\n---\n\nbody" : "Do it.";
    await seedPackage({
      id,
      orgId: null,
      source: "system",
      type,
      draftManifest: manifest,
      draftContent: content,
    });
    const zip = buildMinimalZip(manifest, content, type === "skill" ? "SKILL.md" : "prompt.md");
    await uploadPackageZip(id, "0.1.0", zip);
    const row = await seedPackageVersion({
      packageId: id,
      version: "0.1.0",
      manifest,
      integrity: computeIntegrity(new Uint8Array(zip)),
      artifactSize: zip.byteLength,
    });
    await db.insert(packageDistTags).values({ packageId: id, tag: "latest", versionId: row.id });
  }

  beforeEach(async () => {
    await seedSystem(SYSTEM_AGENT, "agent");
    await seedSystem(SYSTEM_SKILL, "skill");
  });

  it("off (the default): a viewer forks a system agent into their own space", async () => {
    // Documented SOTA behaviour: reading implies copying, as in Notion, Drive
    // and Figma. The viewer holds `agents:write` in their OWN space (they are
    // its admin), which is what the fork's destination asks for.
    const res = await fork(viewer);
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("on: a SYSTEM package is exempt — a viewer, an operator and an admin all fork it", async () => {
    await setRestrictCopy(true);
    for (const who of [viewer, teamMember, admin]) {
      const res = await fork(who);
      expect(res.status, await res.clone().text()).toBe(201);
    }
  });

  it("on: a SYSTEM version's download stays open, agent and skill alike", async () => {
    await setRestrictCopy(true);
    expect((await download(viewer, SYSTEM_AGENT)).status).toBe(200);
    expect((await download(viewer, SYSTEM_SKILL)).status).toBe(200);
  });

  it("on: the home's builder downloads an org package it may share, a viewer may not", async () => {
    await setRestrictCopy(true);
    // The point is that the COPY gate does not fire for this caller: whatever
    // the download answers, it is not a 403.
    expect((await download(author, AGENT, homeId)).status).not.toBe(403);
    await expectProblem(await download(viewer, AGENT, homeId), 403, {
      code: "package_copy_restricted",
    });
    // Off again, and the viewer gets the same non-403 the builder got.
    await setRestrictCopy(false);
    expect((await download(viewer, AGENT, homeId)).status).not.toBe(403);
  });

  it("on: a SKILL of the organization is exempt — the CLI's `code sync` copies by design", async () => {
    // The org's own skill, not the system one: a system package is exempt for a
    // reason of its own, so asserting the skill exemption on one would pass
    // whatever the type rule did.
    await setRestrictCopy(true);
    expect((await download(viewer, SKILL, homeId)).status).not.toBe(403);
    // The control, same caller, same space, same toggle: an AGENT is refused.
    await expectProblem(await download(viewer, AGENT, homeId), 403, {
      code: "package_copy_restricted",
    });
  });

  it("on: an author without `agents:share` still fetches their own DRAFT, not a version", async () => {
    // A custom role that writes agents without sharing them: the draft is the
    // author's working copy, which they already edit byte for byte through the
    // file routes — fetching it whole is editing, not copying it out.
    const user = await createTestUser();
    await addOrgMember(ctx.orgId, user.id, "member");
    const role = await seedSpaceRole({
      orgId: ctx.orgId,
      permissions: ["agents:read", "agents:write"],
    });
    await seedSpaceMember({
      spaceId: homeId,
      userId: user.id,
      presetRole: null,
      customRoleId: role.id,
    });
    const headers = { Cookie: user.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": homeId };
    await setRestrictCopy(true);

    const draft = await app.request(`/api/packages/${AGENT}/draft/download`, { headers });
    expect(draft.status, await draft.clone().text()).toBe(200);
    await expectProblem(
      await app.request(`/api/packages/${AGENT}/0.1.0/download`, { headers }),
      403,
      { code: "package_copy_restricted" },
    );
  });

  it("off: `/bundle` hands the agent to any reader of the space it is installed in", async () => {
    const res = await bundle(viewer);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("on: `/bundle` needs `agents:share` in the home — a viewer is refused", async () => {
    await setRestrictCopy(true);
    // The widest copy door of the three, and the one that has to carry the
    // same gate: read + placement alone would leave a restricted
    // organization's `download` refusal one `appstrate run --local` away from
    // being pointless.
    await expectProblem(await bundle(viewer), 403, { code: "package_copy_restricted" });
    // The home's builder holds it, so the archive is served.
    const allowed = await bundle(author);
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    // Off again, and the viewer gets what the builder got.
    await setRestrictCopy(false);
    expect((await bundle(viewer)).status).toBe(200);
  });

  it("on: reading the package's FILES stays open — a screen is not a copy", async () => {
    await setRestrictCopy(true);
    // The negative control of the whole key: it narrows the routes that hand
    // over a package, not the ones that show it. A viewer who may read the
    // agent still reads its file tree.
    const listed = await fileList(viewer);
    expect(listed.status, await listed.clone().text()).toBe(200);
    // …while the same caller, same space, same toggle, cannot take it away.
    await expectProblem(await bundle(viewer), 403, { code: "package_copy_restricted" });
  });

  it("on: a run is unaffected — a bundle is assembled server-side, never copied", async () => {
    await setRestrictCopy(true);
    expect((await offerToOrg(AGENT)).status).toBe(200);
    const launched = await app.request(`/api/agents/${AGENT}/run`, {
      method: "POST",
      headers: { ...viewer.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(launched.status, await launched.clone().text()).toBe(201);
    await waitForRunPipelineSettled();
  });
});

/**
 * The lock, driven by hand (`services/space-packages.ts` → `sharedWith`).
 *
 * The in-process test above asserts the sequential property: after a committed
 * revoke, the install finds no offer. It cannot see the RACE, and the race is
 * what the lock is for — a revoke whose DELETE has landed but not committed is
 * invisible to a plain SELECT under READ COMMITTED, so without the lock the
 * install sails past it and commits an installation nothing backs. That state
 * is unreachable through any route afterwards: nothing
 * uninstalls it, and the recipient runs the package with their own credentials.
 *
 * Reproducing it needs TWO transactions held open at once, i.e. two
 * connections, i.e. a real PostgreSQL — PGlite is a single-process embedded
 * engine, so under `TEST_TIER=0` there is no interleaving to observe and this
 * block skips with that as its reason (`test/helpers/tier.ts`).
 */
describe("who switches a placement on (R3)", () => {
  /** `POST /api/spaces/{id}/packages` — the one activation door. */
  const activate = (headers: Headers, spaceId: string) =>
    app.request(`/api/spaces/${spaceId}/packages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: AGENT }),
    });

  /** The row placing `AGENT` in `spaceId`, or undefined. */
  const rowIn = async (spaceId: string) =>
    (
      await db
        .select()
        .from(spacePackages)
        .where(and(eq(spacePackages.packageId, AGENT), eq(spacePackages.spaceId, spaceId)))
    )[0];

  /** Holds `<type>:share` in the home, and `preset` in the team space. */
  const sharerWith = async (preset: "builder" | "operator") => {
    const sharer = await principal({ orgRole: "member", space: { id: homeId, preset: "builder" } });
    await seedSpaceMember({ spaceId: teamId, userId: sharer.userId, presetRole: preset });
    return sharer;
  };

  it("leaves the activation door UPDATE-only for a caller without share authority", async () => {
    // A builder of Team holds the activation grant there and no `share` in the
    // home. No row in Team: the door would have to CREATE one, which only
    // `placePackage` does, behind `share` — so 404, and nothing written.
    const teamBuilder = await principal({
      orgRole: "member",
      space: { id: teamId, preset: "builder" },
    });
    await expectProblem(await activate(teamBuilder.headers(teamId), teamId), 404);
    expect(await rowIn(teamId)).toBeUndefined();

    // A row switched off — placed by a sharer who may not activate in Team —
    // is the space's to switch on: the same call now updates it.
    const sharer = await sharerWith("operator");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await rowIn(teamId)).toMatchObject({ enabled: false, sharedBy: sharer.userId });
    const switched = await activate(teamBuilder.headers(teamId), teamId);
    expect(switched.status, await switched.clone().text()).toBe(201);
    expect((await rowIn(teamId))?.enabled).toBe(true);

    // Withdrawn: back to no row, and the call cannot recreate it.
    expect((await revokeShare(sharer.headers(homeId), AGENT, teamId)).status).toBe(204);
    await expectProblem(await activate(teamBuilder.headers(teamId), teamId), 404);
    expect(await rowIn(teamId)).toBeUndefined();
  });

  it("never creates a row outside the home without `placeAs`, even past the route", async () => {
    // The service itself, so a caller that skipped the route's read still meets the rule.
    await expect(
      activatePackage({ orgId: ctx.orgId, spaceId: teamId }, AGENT),
    ).rejects.toMatchObject({ status: 404 });
    expect(await rowIn(teamId)).toBeUndefined();
  });

  it("lands ON for a sharer who may activate in the target", async () => {
    const sharer = await sharerWith("builder");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await rowIn(teamId)).toMatchObject({ enabled: true, sharedBy: sharer.userId });
  });

  it("lands OFF for a sharer who may not activate in the target", async () => {
    const sharer = await sharerWith("operator");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await rowIn(teamId)).toMatchObject({ enabled: false, sharedBy: sharer.userId });
  });

  /** The `package.activated` events of `AGENT`. */
  const activations = () =>
    db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "package.activated"), eq(auditEvents.resourceId, AGENT))!);

  it("audits a share landing ON as an activation, as the activation door does", async () => {
    const sharer = await sharerWith("builder");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await activations()).toEqual([{ after: { spaceId: teamId } }]);
    // A repeat creates nothing and records nothing.
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await activations()).toHaveLength(1);
  });

  it("records no activation for a share landing OFF", async () => {
    const sharer = await sharerWith("operator");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect(await activations()).toEqual([]);
  });
});

describe("a share landing ON names the agent's integrations left off there", () => {
  // The share door, like the activation door, activates one package: an agent
  // landing ON in Team without the integration it requires is told so.
  const SVC = "@shares/svc";

  type Body = { enabled: boolean; warnings: { field: string; code: string; required: boolean }[] };

  beforeEach(async () => {
    await seedPackage({
      id: SVC,
      orgId: ctx.orgId,
      type: "integration",
      homeSpaceId: homeId,
      draftManifest: localIntegrationManifest({
        name: SVC,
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
    // The version a share runs outside the home requires it.
    await seedPublishedVersion(AGENT, "0.2.0", {
      manifest: {
        name: AGENT,
        version: "0.2.0",
        type: "agent",
        schema_version: "0.2",
        dependencies: { integrations: { [SVC]: "^1.0.0" } },
        integrations_configuration: { [SVC]: { tools: ["search"], required: true } },
      },
      content: "Do the thing.",
    });
  });

  const sharerWith = async (preset: "builder" | "operator") => {
    const sharer = await principal({ orgRole: "member", space: { id: homeId, preset: "builder" } });
    await seedSpaceMember({ spaceId: teamId, userId: sharer.userId, presetRole: preset });
    return sharer;
  };

  it("carries one `integration_not_active` item when the row lands ON", async () => {
    const sharer = await sharerWith("builder");
    const res = await shareWithSpace(sharer.headers(homeId), AGENT, teamId);
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as Body;
    expect(body.enabled).toBe(true);
    expect(body.warnings).toEqual([
      expect.objectContaining({
        field: `integrations.${SVC}`,
        code: "integration_not_active",
        required: true,
      }),
    ]);
    // Activated nothing else.
    expect(await activeIn(teamId, SVC)).toBe(false);
  });

  it("carries `[]` when the row lands OFF — nothing was switched on", async () => {
    // The members who switch it on meet the same item at the activation door.
    const sharer = await sharerWith("operator");
    const res = await shareWithSpace(sharer.headers(homeId), AGENT, teamId);
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as Body;
    expect(body.enabled).toBe(false);
    expect(body.warnings).toEqual([]);
  });

  it("carries `[]` for a space row already ON when the caller holds no activation grant there", async () => {
    const sharer = await sharerWith("operator");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    expect((await takeUpOffer(owner(teamId), AGENT, teamId)).status).toBe(201);
    expect(await activeIn(teamId, AGENT)).toBe(true);

    const res = await shareWithSpace(sharer.headers(homeId), AGENT, teamId);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(((await res.json()) as Body).warnings).toEqual([]);
  });

  it("carries `[]` when a sharer who may activate re-posts onto a row a member switched OFF", async () => {
    // The re-post leaves the row's state as it stands, so nothing is on to warn about.
    const sharer = await sharerWith("builder");
    expect((await shareWithSpace(sharer.headers(homeId), AGENT, teamId)).status).toBe(201);
    const off = await app.request(`/api/spaces/${teamId}/packages/${AGENT}`, {
      method: "DELETE",
      headers: owner(teamId),
    });
    expect(off.status, await off.clone().text()).toBe(204);

    const res = await shareWithSpace(sharer.headers(homeId), AGENT, teamId);
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as Body;
    expect(body.enabled).toBe(false);
    expect(body.warnings).toEqual([]);
  });
});

describe("the placement is judged against the LOCKED home", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("refuses when the caller holds no share authority in the home the insert is judged against", async () => {
    // A CONTRACT test, not a race reproduction: it pins that the placement
    // door consults the predicate against the home it LOCKED, and refuses on
    // a negative answer, before writing anything.
    //
    // Why it has to: the route authorizes with `assertPackageShareAccess`
    // against the home as it stood when the request arrived, and
    // `PUT …/{scope}/{name}/home` can commit a new home in between.
    const ctx = await createTestContext({ orgSlug: "locked-home" });
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    const AGENT_ID = "@locked-home/agent";
    await seedPackage({
      id: AGENT_ID,
      orgId: ctx.orgId,
      type: "agent",
      draftManifest: { name: AGENT_ID, version: "0.1.0", type: "agent" },
      draftContent: "prompt",
    });
    await seedPublishedVersion(AGENT_ID, "0.1.0");
    const share = (authorizeHome: () => boolean) =>
      sharePackage({
        packageId: AGENT_ID,
        spaceId: other.id,
        orgId: ctx.orgId,
        placeAs: { sharedBy: ctx.user.id, authorizeHome },
        enabled: false,
      });

    await expect(share(() => false)).rejects.toThrow();

    // Nothing written: the refusal happens inside the transaction, before the
    // insert, so a rejected placement leaves no row behind.
    await assertDbMissing(spacePackages, eq(spacePackages.spaceId, other.id));

    // The positive control — the same call with the authority granted writes it.
    expect(await share(() => true)).toMatchObject({ placed: true, activated: false });
  });

  // The tenant boundary is the service's own, not the route's and not the
  // `authorizeHome` callback's: `space_packages` carries no `org_id`, so a
  // placement naming another organization's space has to be refused here.
  // `authorizeHome` is forced TRUE so the test cannot pass for the wrong
  // reason — it is the org predicate under test, not the authority above it.
  it("refuses a placement naming a space of another organization, even with the authority granted", async () => {
    const ctx = await createTestContext({ orgSlug: "share-org-a" });
    const stranger = await createTestContext({ orgSlug: "share-org-b" });
    const AGENT_ID = "@share-org-a/agent";
    await seedPackage({
      id: AGENT_ID,
      orgId: ctx.orgId,
      type: "agent",
      draftManifest: { name: AGENT_ID, version: "0.1.0", type: "agent" },
      draftContent: "prompt",
    });
    await seedPublishedVersion(AGENT_ID, "0.1.0");

    await expect(
      sharePackage({
        packageId: AGENT_ID,
        spaceId: stranger.defaultSpaceId,
        orgId: ctx.orgId,
        placeAs: { sharedBy: ctx.user.id, authorizeHome: () => true },
        enabled: false,
      }),
    ).rejects.toThrow();

    await assertDbMissing(spacePackages, eq(spacePackages.spaceId, stranger.defaultSpaceId));
  });
});
