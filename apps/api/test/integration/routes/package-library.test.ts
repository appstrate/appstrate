// SPDX-License-Identifier: Apache-2.0

/**
 * The library, in its two shapes — a map of PLACEMENTS (RBAC spec §6.8).
 *
 * One row per package, one `placements` entry per space the package is placed
 * in and the caller reads, saying WHY it is there (`via`) and whether that
 * space runs it (`state`). There is no `shared` section in either shape: a
 * package placed and not switched on is a placement with `state: "inactive"`,
 * on the package's own row and behind the same switch as every other space.
 *
 * The fixture is the shape the three axes are hardest to tell apart in: one
 * agent homed in Alpha, offered to Beta and taken up there, offered to Gamma
 * and NOT taken up, switched off again in Delta, plus a system skill nobody
 * placed anywhere.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { organizationMembers, packages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedPackage,
  seedPackageShare,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import {
  __resetSystemIntegrationsForTest,
  initSystemIntegrations,
} from "../../../src/services/integration-client-registry.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { isIntegrationActive } from "../../../src/services/integration-connections.ts";

const app = getTestApp();

afterEach(() => __resetSystemIntegrationsForTest());

const AGENT = "@lib/worker";
/** A package of the organization that belongs to no team: homed in the DEFAULT space. */
const TEAMLESS = "@lib/teamless";
const SYSTEM_SKILL = "@appstrate/system-skill";

interface Placement {
  space_id: string;
  via: "home" | "shared" | "system";
  state: "active" | "inactive" | "none";
  shared_by: { user_id: string; name: string } | null;
}

interface LibraryRow {
  id: string;
  icon: string | null;
  source_kind: string | null;
  used_by_agents: number;
  home_space_id: string | null;
  home_writable: boolean;
  allowed_actions: string[];
  placements: Placement[];
  activation: { spaceId: string; activate: string; deactivate: string }[];
}

interface LibraryBody {
  object: string;
  spaces: { id: string; name: string; isDefault: boolean }[];
  packages: Record<string, LibraryRow[]>;
}

let ctx: TestContext;
let alphaId: string;
let betaId: string;
let gammaId: string;
let deltaId: string;

const owner = (spaceId: string) => ({
  Cookie: ctx.cookie,
  "X-Org-Id": ctx.orgId,
  "X-Space-Id": spaceId,
});

async function orgLibrary(headers: Record<string, string>): Promise<LibraryBody> {
  const res = await app.request("/api/library", { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as LibraryBody;
}

async function spaceLibrary(
  headers: Record<string, string>,
  spaceId: string,
): Promise<LibraryBody> {
  const res = await app.request(`/api/spaces/${spaceId}/library`, { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as LibraryBody;
}

const rowOf = (body: LibraryBody, type: string, id: string) =>
  body.packages[type]?.find((entry) => entry.id === id);

const placementOf = (row: LibraryRow | undefined, spaceId: string) =>
  row?.placements.find((p) => p.space_id === spaceId);

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "liborg" });
  alphaId = ctx.defaultSpaceId;
  betaId = (await seedSpace({ orgId: ctx.orgId, name: "Beta" })).id;
  gammaId = (await seedSpace({ orgId: ctx.orgId, name: "Gamma" })).id;
  deltaId = (await seedSpace({ orgId: ctx.orgId, name: "Delta" })).id;

  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    createdBy: ctx.user.id,
    homeSpaceId: alphaId,
    draftManifest: { name: AGENT, version: "0.1.0", type: "agent", display_name: "Worker" },
  });
  // Home: active where it lives.
  await seedSpacePackage(alphaId, AGENT);
  // Offered to Beta and taken up.
  await seedPackageShare(betaId, AGENT, ctx.user.id);
  await seedSpacePackage(betaId, AGENT);
  // Offered to Gamma and NOT taken up — the pending offer.
  await seedPackageShare(gammaId, AGENT, ctx.user.id);
  // Offered to Delta, taken up, then switched off.
  await seedPackageShare(deltaId, AGENT, null);
  await seedSpacePackage(deltaId, AGENT, { enabled: false });
});

describe("GET /api/library — the organization map", () => {
  it("renders every placement with its reason and its state, and one row per package", async () => {
    const body = await orgLibrary(owner(alphaId));
    const rows = body.packages.agent?.filter((entry) => entry.id === AGENT) ?? [];
    expect(rows).toHaveLength(1);
    const row = rows[0]!;

    expect(placementOf(row, alphaId)).toEqual({
      space_id: alphaId,
      via: "home",
      state: "active",
      // A home places the package by owning it — nobody offered it.
      shared_by: null,
    });
    expect(placementOf(row, betaId)).toMatchObject({ via: "shared", state: "active" });
    expect(placementOf(row, betaId)?.shared_by?.user_id).toBe(ctx.user.id);
    // Placed, and nothing has switched it on: a row saying `false`.
    expect(placementOf(row, gammaId)).toMatchObject({ via: "shared", state: "inactive" });
    // Taken up and put back down — the row and its settings survive, which is
    // exactly what `inactive` reports and `none` does not.
    expect(placementOf(row, deltaId)).toMatchObject({ via: "shared", state: "inactive" });
    // A share written by a home MOVE names no author.
    expect(placementOf(row, deltaId)?.shared_by).toBeNull();

    expect(row.home_space_id).toBe(alphaId);
    expect(row.home_writable).toBe(true);
    expect(row.allowed_actions).toContain("choose_spaces");
  });

  it("carries no `shared` section — the offer is on the row", async () => {
    const res = await app.request("/api/library", { headers: owner(alphaId) });
    expect(Object.keys((await res.json()) as object).sort()).toEqual([
      "object",
      "packages",
      "spaces",
    ]);
  });

  it("lists a package that belongs to no team by its placement in the DEFAULT space", async () => {
    // There is no such thing as a package "placed nowhere" to give a row of
    // its own any more: an organization's
    // package is homed in one of its spaces, and one that belongs to no team is
    // homed in the default. So it is listed the way every other package is —
    // through its placements — and its home is a space with an id, writable by
    // that space's builders rather than by administrators alone.
    await seedPackage({
      id: TEAMLESS,
      orgId: ctx.orgId,
      type: "skill",
      homeSpaceId: alphaId,
      draftManifest: { name: TEAMLESS, version: "0.1.0", type: "skill" },
    });
    const row = rowOf(await orgLibrary(owner(alphaId)), "skill", TEAMLESS);
    expect(row).toBeDefined();
    expect(row!.home_space_id).toBe(alphaId);
    // Homed, never switched on: `via: "home"`, `state: "none"` — the same two
    // axes as any other row.
    expect(row!.placements).toEqual([
      { space_id: alphaId, via: "home", state: "none", shared_by: null },
    ]);
  });

  it("is refused to an API key, pinned to one space", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: alphaId,
      createdBy: ctx.user.id,
      scopes: ["spaces:read", "agents:read", "skills:read"],
    });
    await expectProblem(
      await app.request("/api/library", {
        headers: { Authorization: `Bearer ${key.rawKey}` },
      }),
      403,
    );
  });

  it("answers a member the union of the libraries of the spaces it reads", async () => {
    // A closed space the member is not in, homing an agent placed nowhere else.
    const hidden = await seedSpace({ orgId: ctx.orgId, name: "Hidden", visibility: "closed" });
    await seedPackage({
      id: "@lib/hidden",
      orgId: ctx.orgId,
      type: "agent",
      homeSpaceId: hidden.id,
    });
    const member = await createTestUser();
    await addOrgMember(ctx.orgId, member.id, "member");
    const headers = { Cookie: member.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": alphaId };

    const listed = (await (await app.request("/api/spaces", { headers })).json()) as {
      data: { id: string; access: string; permissions: string[] }[];
    };
    const readable = listed.data.filter(
      (space) => space.access === "member" && space.permissions.includes("spaces:read"),
    );
    const perSpace = await Promise.all(readable.map((space) => spaceLibrary(headers, space.id)));
    const merged = new Map<string, LibraryRow>();
    for (const body of perSpace) {
      for (const [type, rows] of Object.entries(body.packages)) {
        for (const row of rows) {
          const key = `${type}:${row.id}`;
          const seen = merged.get(key);
          merged.set(
            key,
            seen ? { ...seen, placements: [...seen.placements, ...row.placements] } : row,
          );
        }
      }
    }

    const org = await orgLibrary(headers);
    expect(org.spaces.map((space) => space.id).sort()).toEqual(
      readable.map((space) => space.id).sort(),
    );
    expect(org.spaces.some((space) => space.id === hidden.id)).toBe(false);
    const orgRows = new Map<string, LibraryRow>(
      Object.entries(org.packages).flatMap(([type, rows]) =>
        rows.map((row): [string, LibraryRow] => [`${type}:${row.id}`, row]),
      ),
    );
    expect([...orgRows.keys()].sort()).toEqual([...merged.keys()].sort());
    for (const [key, row] of merged) {
      const sortBySpace = (placements: Placement[]) =>
        [...placements].sort((a, b) => a.space_id.localeCompare(b.space_id));
      expect(sortBySpace(orgRows.get(key)!.placements)).toEqual(sortBySpace(row.placements));
    }
    expect(orgRows.has("agent:@lib/hidden")).toBe(false);
    // The control: the owner, who reads the hidden space, sees both.
    const ownerMap = await orgLibrary(owner(alphaId));
    expect(ownerMap.spaces.some((space) => space.id === hidden.id)).toBe(true);
    expect(rowOf(ownerMap, "agent", "@lib/hidden")).toBeDefined();
  });
});

describe("used_by_agents", () => {
  const SKILL = "@lib/shared-skill";
  const UNUSED = "@lib/unused-skill";

  beforeEach(async () => {
    for (const id of [SKILL, UNUSED]) {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "skill",
        homeSpaceId: alphaId,
        draftManifest: { name: id, version: "0.1.0", type: "skill" },
      });
    }
    // Two dependents: one in a space the member reads, one in a closed space it does not.
    const hidden = await seedSpace({ orgId: ctx.orgId, name: "Hidden", visibility: "closed" });
    for (const [id, homeSpaceId] of [
      ["@lib/reader-a", betaId],
      ["@lib/reader-b", hidden.id],
    ] as const) {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId,
        draftManifest: {
          name: id,
          version: "0.1.0",
          type: "agent",
          dependencies: { skills: { [SKILL]: "^0.1.0" } },
        },
      });
    }
  });

  it("counts the organization's dependents in every space, whatever the caller reads", async () => {
    const member = await createTestUser();
    await addOrgMember(ctx.orgId, member.id, "member");
    for (const headers of [owner(alphaId), { Cookie: member.cookie, "X-Org-Id": ctx.orgId }]) {
      const body = await orgLibrary(headers);
      expect(rowOf(body, "skill", SKILL)?.used_by_agents).toBe(2);
      expect(rowOf(body, "skill", UNUSED)?.used_by_agents).toBe(0);
    }
  });

  it("announces the refusal of the deletion it counts", async () => {
    const headers = owner(alphaId);
    const res = await app.request(`/api/packages/skills/${SKILL}`, { method: "DELETE", headers });
    await expectProblem(res, 409);
    const unused = await app.request(`/api/packages/skills/${UNUSED}`, {
      method: "DELETE",
      headers,
    });
    expect(unused.status, await unused.clone().text()).toBe(204);
  });

  it("counts no skill declaring the package, which still refuses its deletion", async () => {
    const WRAPPER = "@lib/wrapper-skill";
    await seedPackage({
      id: WRAPPER,
      orgId: ctx.orgId,
      type: "skill",
      homeSpaceId: alphaId,
      draftManifest: {
        name: WRAPPER,
        version: "0.1.0",
        type: "skill",
        dependencies: { skills: { [UNUSED]: "^0.1.0" } },
      },
    });
    const headers = owner(alphaId);
    expect(rowOf(await orgLibrary(headers), "skill", UNUSED)?.used_by_agents).toBe(0);
    const detail = await app.request(`/api/packages/skills/${UNUSED}`, { headers });
    expect(detail.status).toBe(200);
    const { dependents } = (await detail.json()) as {
      dependents: { id: string; type: string }[];
    };
    expect(dependents).toMatchObject([{ id: WRAPPER, type: "skill" }]);
    const res = await app.request(`/api/packages/skills/${UNUSED}`, { method: "DELETE", headers });
    const problem = await expectProblem(res, 409, { code: "in_use" });
    expect(problem.detail).toBe(`Skill '${UNUSED}' is used by 1 package(s)`);
  });

  it("is the count the space's own index serves", async () => {
    // The index lists what is active here.
    await seedSpacePackage(alphaId, SKILL);
    const index = await app.request("/api/packages/skills", { headers: owner(alphaId) });
    expect(index.status).toBe(200);
    const rows = ((await index.json()) as { data: { id: string; used_by_agents: number }[] }).data;
    expect(rows.find((row) => row.id === SKILL)?.used_by_agents).toBe(2);
  });
});

describe("GET /api/spaces/{id}/library — one space's page", () => {
  it("narrows the placements to the requested space", async () => {
    const row = rowOf(await spaceLibrary(owner(betaId), betaId), "agent", AGENT);
    expect(row?.placements.map((p) => p.space_id)).toEqual([betaId]);
    expect(placementOf(row, betaId)).toMatchObject({ via: "shared", state: "active" });
  });

  it("shows a placement switched off as a placement of the row, with its sharer", async () => {
    const row = rowOf(await spaceLibrary(owner(gammaId), gammaId), "agent", AGENT);
    expect(row?.placements).toHaveLength(1);
    expect(placementOf(row, gammaId)).toMatchObject({ via: "shared", state: "inactive" });
    expect(placementOf(row, gammaId)?.shared_by?.user_id).toBe(ctx.user.id);
  });

  it("stops naming a sharer who has LEFT the organization", async () => {
    // `space_packages.shared_by` is `ON DELETE SET NULL` on `user`, so deleting
    // the ACCOUNT clears it — but leaving the ORG clears nothing, and this map
    // is served to every owner and admin, on every row. The membership is part
    // of the join, so the name never leaves the database rather than being
    // filtered out afterwards.
    const outsider = await createTestUser();
    await addOrgMember(ctx.orgId, outsider.id, "member");
    const shared = "@lib/from-a-leaver";
    await seedAgent({ id: shared, orgId: ctx.orgId, homeSpaceId: alphaId });
    await seedPackageShare(gammaId, shared, outsider.id);

    const named = rowOf(await spaceLibrary(owner(gammaId), gammaId), "agent", shared);
    expect(placementOf(named, gammaId)?.shared_by?.user_id).toBe(outsider.id);

    await db
      .delete(organizationMembers)
      .where(
        and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, outsider.id)),
      );

    const anonymous = rowOf(await spaceLibrary(owner(gammaId), gammaId), "agent", shared);
    // The placement still stands — only the name behind it is withheld.
    expect(placementOf(anonymous, gammaId)).toMatchObject({ via: "shared", state: "inactive" });
    expect(placementOf(anonymous, gammaId)?.shared_by).toBeNull();
  });

  it("offers a package the caller could still PLACE here, with an empty placements array", async () => {
    // The candidate rule: a package whose home grants the caller `<type>:share`
    // is listed for a TEAM destination, because `POST /api/spaces/{id}/packages`
    // would create the offer along with the activation. Nothing places it here
    // yet, so it has no placement to report.
    const fresh = (await seedSpace({ orgId: ctx.orgId, name: "Fresh" })).id;
    const row = rowOf(await spaceLibrary(owner(fresh), fresh), "agent", AGENT);
    expect(row).toBeDefined();
    expect(row!.placements).toEqual([]);
    expect(row!.allowed_actions).toContain("choose_spaces");
  });

  it("lists in a PERSONAL destination what its owner's teams run, as reached, never as a candidate", async () => {
    // `GET /api/spaces` says `personal: true` and never whose (§3.6), and the
    // listing only ever carries the caller's OWN — which is what makes the
    // flag enough to find it. The lazy repair provisions it on that same call.
    const listed = await app.request("/api/spaces", { headers: owner(alphaId) });
    expect(listed.status, await listed.clone().text()).toBe(200);
    const mine = ((await listed.json()) as { data: { id: string; personal: boolean }[] }).data;
    const own = mine.find((space) => space.personal);
    expect(own).toBeDefined();
    const row = rowOf(await spaceLibrary(owner(own!.id), own!.id), "agent", AGENT);
    expect(placementOf(row, own!.id)).toMatchObject({ via: "organization", state: "active" });
  });

  it("never lets the owner activate in their personal space what does not reach it", async () => {
    // `POST /api/spaces/{id}/packages` answers 404 there (a personal space is no placement
    // target), so the verdict says `not_shareable`, while a team space the caller may place into
    // is `allowed`.
    const unplaced = "@lib/unplaced";
    await seedAgent({
      id: unplaced,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      homeSpaceId: alphaId,
      draftManifest: { name: unplaced, version: "0.1.0", type: "agent" },
    });
    const listed = await app.request("/api/spaces", { headers: owner(alphaId) });
    const mine = ((await listed.json()) as { data: { id: string; personal: boolean }[] }).data;
    const own = mine.find((space) => space.personal)!;
    const row = rowOf(await orgLibrary(owner(alphaId)), "agent", unplaced);
    const cell = (spaceId: string) => row?.activation.find((c) => c.spaceId === spaceId);
    expect(cell(own.id)).toMatchObject({ activate: "not_shareable" });
    expect(cell(betaId)).toMatchObject({ activate: "allowed" });
  });

  it("withholds a placement in a space the caller cannot read", async () => {
    // A builder of Beta alone must learn nothing about Alpha, Gamma or Delta
    // from this page — the placements are the caller's own reach, not the
    // package's.
    const user = await createTestUser();
    await addOrgMember(ctx.orgId, user.id, "guest");
    await seedSpaceMember({ spaceId: betaId, userId: user.id, presetRole: "builder" });
    const headers = { Cookie: user.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": betaId };
    const row = rowOf(await spaceLibrary(headers, betaId), "agent", AGENT);
    expect(row?.placements.map((p) => p.space_id)).toEqual([betaId]);
    // …and the home is withheld with it: the id would name a space they cannot
    // enter.
    expect(row?.home_space_id).toBeNull();
    expect(row?.home_writable).toBe(false);
  });

  it("answers an API key within its pinned space only", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: betaId,
      createdBy: ctx.user.id,
      scopes: ["spaces:read", "agents:read", "skills:read"],
    });
    const headers = { Authorization: `Bearer ${key.rawKey}` };
    const body = await spaceLibrary(headers, betaId);
    expect(body.spaces.map((space) => space.id)).toEqual([betaId]);
    expect(rowOf(body, "agent", AGENT)?.placements.map((p) => p.space_id)).toEqual([betaId]);
    // And it never leaves that space: the pin is enforced before the library is
    // even read, so a key never sees a sibling space's placements.
    const fresh = (await seedSpace({ orgId: ctx.orgId, name: "Unpinned" })).id;
    await expectProblem(await app.request(`/api/spaces/${fresh}/library`, { headers }), 403);
  });
});

describe("system packages", () => {
  beforeEach(async () => {
    await seedPackage({
      id: SYSTEM_SKILL,
      orgId: null,
      type: "skill",
      source: "system",
      draftManifest: { name: SYSTEM_SKILL, version: "1.0.0", type: "skill" },
    });
  });

  it("place themselves in every readable space, and are active there", async () => {
    const row = rowOf(await orgLibrary(owner(alphaId)), "skill", SYSTEM_SKILL);
    expect(row).toBeDefined();
    const spaces = row!.placements.map((p) => p.space_id).sort();
    expect(spaces).toEqual([alphaId, betaId, gammaId, deltaId].sort());
    for (const placement of row!.placements) {
      expect(placement).toMatchObject({ via: "system", state: "active", shared_by: null });
    }
  });

  it("read `inactive` where a placement row says so — the row outranks the default", async () => {
    // The ROW always wins, a system package included: the deployment's default
    // only decides where the space has stated nothing. Rendering `active` over
    // an explicit `false` would be a switch that changes nothing — and the run
    // gate reads the same rule, so the space really does stop running it.
    await seedSpacePackage(alphaId, SYSTEM_SKILL, { enabled: false });
    const row = rowOf(await orgLibrary(owner(alphaId)), "skill", SYSTEM_SKILL);
    expect(placementOf(row, alphaId)).toMatchObject({ via: "system", state: "inactive" });
    // Only here: the other spaces never answered, so they keep the default.
    expect(placementOf(row, betaId)).toMatchObject({ via: "system", state: "active" });
  });
});

describe("integrations take their state from the activation resolver", () => {
  const INTEGRATION = "@lib/gmail";

  beforeEach(async () => {
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      homeSpaceId: alphaId,
      draftManifest: { name: INTEGRATION, version: "0.1.0", type: "integration" },
    });
  });

  it("reads `none` with no row, `active` when enabled and `inactive` when switched off", async () => {
    // Reading `space_packages` directly would have been enough for the first
    // two and wrong for a system integration, which is active with no row at
    // all — hence the resolver, and hence this trio as its pin.
    const stateIn = async (spaceId: string) =>
      placementOf(rowOf(await orgLibrary(owner(alphaId)), "integration", INTEGRATION), spaceId)
        ?.state;

    expect(await stateIn(alphaId)).toBe("none");
    await seedSpacePackage(alphaId, INTEGRATION);
    expect(await stateIn(alphaId)).toBe("active");
    await seedSpacePackage(alphaId, INTEGRATION, { enabled: false });
    expect(await stateIn(alphaId)).toBe("inactive");
  });

  it("projects the activation rule in a personal space, system integrations included", async () => {
    // A personal space RUNS what the activation rule says it runs: a
    // default-on system integration is active there with no row, exactly as
    // the run gate reads it. The map used to drop that placement, so the SPA
    // listed an integration the run would use as missing, and the owner had
    // no switch to turn off one running on their own connections.
    // Runtime-bound: the one kind of system integration on by default (naming an
    // integration in SYSTEM_INTEGRATIONS activates nothing).
    const SYSTEM_INTEGRATION = "@appstrate/platform";
    const restore = await installRuntimeBoundSystemPackages();
    try {
      const listed = await app.request("/api/spaces", { headers: owner(alphaId) });
      const mine = ((await listed.json()) as { data: { id: string; personal: boolean }[] }).data;
      const personalId = mine.find((space) => space.personal)!.id;

      const placementIn = async () =>
        placementOf(
          rowOf(
            await spaceLibrary(owner(personalId), personalId),
            "integration",
            SYSTEM_INTEGRATION,
          ),
          personalId,
        );

      // No row: the deployment's default, active — the run gate's own answer.
      expect(await placementIn()).toMatchObject({ via: "system", state: "active" });
      expect(await isIntegrationActive(SYSTEM_INTEGRATION, personalId)).toBe(true);

      // The owner's sticky opt-out is on the map too, and both readers agree.
      await seedSpacePackage(personalId, SYSTEM_INTEGRATION, { enabled: false });
      expect(await placementIn()).toMatchObject({ via: "system", state: "inactive" });
      expect(await isIntegrationActive(SYSTEM_INTEGRATION, personalId)).toBe(false);
    } finally {
      restore();
    }
  });

  it("lists a system integration the deployment does not offer as `none` in a personal space", async () => {
    // Placed everywhere, switched on nowhere without a row: the same answer a
    // team space gets, so a personal space is no exception to the rule.
    const CATALOG_INTEGRATION = "@appstrate/system-catalog-only";
    // Naming it in SYSTEM_INTEGRATIONS changes nothing: it only offers a platform client.
    initSystemIntegrations([
      {
        id: CATALOG_INTEGRATION,
        clients: [{ id: "catalog-sys", auth_key: "oauth", client_id: "cid", client_secret: "sec" }],
      },
    ]);
    await seedPackage({
      id: CATALOG_INTEGRATION,
      orgId: null,
      source: "system",
      type: "integration",
      homeSpaceId: null,
      draftManifest: { name: CATALOG_INTEGRATION, version: "1.0.0", type: "integration" },
    });

    const listed = await app.request("/api/spaces", { headers: owner(alphaId) });
    const mine = ((await listed.json()) as { data: { id: string; personal: boolean }[] }).data;
    const personalId = mine.find((space) => space.personal)!.id;

    const placement = placementOf(
      rowOf(await spaceLibrary(owner(personalId), personalId), "integration", CATALOG_INTEGRATION),
      personalId,
    );
    expect(placement).toMatchObject({ via: "system", state: "none" });
    expect(await isIntegrationActive(CATALOG_INTEGRATION, personalId)).toBe(false);
  });

  it("carries an integration's manifest icon and source, even where it runs nowhere, and neither for the other types", async () => {
    const LOGO_INTEGRATION = "@appstrate/system-logo";
    await seedPackage({
      id: LOGO_INTEGRATION,
      orgId: null,
      source: "system",
      type: "integration",
      homeSpaceId: null,
      draftManifest: {
        name: LOGO_INTEGRATION,
        version: "1.0.0",
        type: "integration",
        icon: "logos:airtable",
        source: { kind: "remote", url: "https://mcp.example.com/mcp" },
      },
    });
    await db
      .update(packages)
      .set({ draftManifest: { name: AGENT, version: "0.1.0", type: "agent", icon: "lucide:bot" } })
      .where(eq(packages.id, AGENT));

    const body = await orgLibrary(owner(alphaId));
    const logo = rowOf(body, "integration", LOGO_INTEGRATION);
    // Active in no space: the index spanning the spaces does not list it, the library does.
    expect(logo?.placements.every((p) => p.state !== "active")).toBe(true);
    expect(logo).toMatchObject({ icon: "logos:airtable", source_kind: "remote" });
    expect(rowOf(body, "integration", INTEGRATION)).toMatchObject({
      icon: null,
      source_kind: "none",
    });
    expect(rowOf(body, "agent", AGENT)).toMatchObject({ icon: null, source_kind: null });
  });
});

describe("the home trio travels with every row", () => {
  it("answers `home_writable` and the share verdict per caller", async () => {
    const viewer = await createTestUser();
    await addOrgMember(ctx.orgId, viewer.id, "guest");
    await seedSpaceMember({ spaceId: alphaId, userId: viewer.id, presetRole: "viewer" });
    const headers = { Cookie: viewer.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": alphaId };

    const row = rowOf(await spaceLibrary(headers, alphaId), "agent", AGENT);
    expect(row?.home_space_id).toBe(alphaId);
    // A viewer reads the home and governs nothing in it — the pair is not one
    // boolean under two names.
    expect(row?.home_writable).toBe(false);
    expect(row?.allowed_actions).not.toContain("choose_spaces");
    // The share verdict rides in `allowed_actions` alone.
    expect(row).not.toHaveProperty("home_shareable");
    // The package still IS placed here, and the page says so.
    expect(placementOf(row, alphaId)).toMatchObject({ via: "home", state: "active" });
  });

  it("does not disclose a home the caller cannot reach", async () => {
    await db.update(packages).set({ homeSpaceId: gammaId }).where(eq(packages.id, AGENT));
    const user = await createTestUser();
    await addOrgMember(ctx.orgId, user.id, "guest");
    await seedSpaceMember({ spaceId: betaId, userId: user.id, presetRole: "builder" });
    const headers = { Cookie: user.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": betaId };
    expect(rowOf(await spaceLibrary(headers, betaId), "agent", AGENT)?.home_space_id).toBeNull();
  });
});
