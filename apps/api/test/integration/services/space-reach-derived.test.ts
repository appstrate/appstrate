// SPDX-License-Identifier: Apache-2.0

/**
 * The personal-space branch of `reachesSpaceSql`: the personal space of U reaches X through a team
 * space T of the organization where U holds `agents:run`, and what X asks of U there (`holds`),
 * and X reaches T (`personalVia`), plus X's home. Derived at read time; a subject without
 * `personalVia` (a connection) never derives.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import type { OrgRole, SpaceRolePreset, SpaceVisibility } from "@appstrate/core/permissions";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { addOrgMember, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedBareUser, seedSpace, seedSpaceGrant, seedSpaceMember } from "../../helpers/seed.ts";
import type { Permission } from "../../../src/lib/permissions.ts";
import { reachesSpaceSql, type OwnerHolds } from "../../../src/services/space-reach.ts";

getTestApp();

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
});

async function seedUser(orgRole: OrgRole | null): Promise<string> {
  const id = await seedBareUser();
  if (orgRole) await addOrgMember(ctx.orgId, id, orgRole);
  return id;
}

async function personalOf(ownerUserId: string): Promise<string> {
  return (await seedSpace({ orgId: ctx.orgId, name: "Mine", ownerUserId, visibility: "private" }))
    .id;
}

function team(visibility: SpaceVisibility = "open", defaultRole: SpaceRolePreset = "viewer") {
  return seedSpace({
    orgId: ctx.orgId,
    name: "Team",
    visibility,
    defaultRole,
  });
}

/**
 * A subject that reaches the team spaces `via` only (a package active there), with no home;
 * `asks` is what it requires of the owner there beside `agents:run`.
 */
async function reaches(
  personalId: string,
  via: string | string[] | null,
  { home, asks }: { home?: string; asks?: Permission } = {},
): Promise<boolean> {
  const vias = via === null ? [] : [via].flat();
  const subject = {
    org: sql`${ctx.orgId}::uuid`,
    ...(home ? { home: sql`${home}::text` } : {}),
    team: sql`false`,
    ...(via === null
      ? {}
      : {
          personalVia: (t: SQL, holds: OwnerHolds) =>
            sql`${t} IN (${sql.join(
              vias.map((v) => sql`${v}::text`),
              sql`, `,
            )}) AND ${asks ? holds(asks) : sql`true`}`,
        }),
  };
  const [hit] = await db
    .select({ ok: sql<boolean>`${reachesSpaceSql(personalId, subject)}` })
    .from(sql`(SELECT 1) one`);
  return hit!.ok;
}

describe("a personal space derives through a team space where its owner runs agents and holds what the subject asks", () => {
  it("a member with a preset granting agents:run in T: derived", async () => {
    const u = await seedUser("member");
    const t = await team("closed");
    await seedSpaceMember({ spaceId: t.id, userId: u, presetRole: "operator" });
    expect(await reaches(await personalOf(u), t.id)).toBe(true);
  });

  it("a viewer in T: not derived", async () => {
    const u = await seedUser("member");
    const t = await team("closed");
    await seedSpaceMember({ spaceId: t.id, userId: u, presetRole: "viewer" });
    expect(await reaches(await personalOf(u), t.id)).toBe(false);
  });

  it("a runner in T: derived for a subject asking nothing more, not for one asking a read", async () => {
    const u = await seedUser("member");
    const t = await team("closed");
    await seedSpaceMember({ spaceId: t.id, userId: u, presetRole: "runner" });
    const p = await personalOf(u);
    expect(await reaches(p, t.id)).toBe(true);
    expect(await reaches(p, t.id, { asks: "agents:read" })).toBe(false);
    expect(await reaches(p, t.id, { asks: "skills:read" })).toBe(false);
    // What a runner reads in T still derives.
    expect(await reaches(p, t.id, { asks: "integrations:read" })).toBe(true);
  });

  it("a team space open to members as runners derives no more than the explicit role", async () => {
    const t = await team("open", "runner");
    const p = await personalOf(await seedUser("member"));
    expect(await reaches(p, t.id)).toBe(true);
    expect(await reaches(p, t.id, { asks: "agents:read" })).toBe(false);
  });

  it("a custom role derives what it both runs and reads", async () => {
    const grant = async (permissions: string[]) => {
      const u = await seedUser("member");
      const t = await team("closed");
      await seedSpaceGrant({ orgId: ctx.orgId, spaceId: t.id, userId: u, permissions });
      return reaches(await personalOf(u), t.id, { asks: "agents:read" });
    };
    expect(await grant(["agents:run", "runs:read"])).toBe(false);
    expect(await grant(["agents:read"])).toBe(false);
    expect(await grant(["agents:run", "runs:read", "agents:read"])).toBe(true);
  });

  it("the run and what the subject asks are held in one team space, not one in each", async () => {
    const u = await seedUser("member");
    const reads = await team("closed");
    const runs = await team("closed");
    await seedSpaceMember({ spaceId: reads.id, userId: u, presetRole: "viewer" });
    await seedSpaceMember({ spaceId: runs.id, userId: u, presetRole: "runner" });
    const p = await personalOf(u);
    expect(await reaches(p, [reads.id, runs.id], { asks: "agents:read" })).toBe(false);
  });

  it("one admissible team space among those the subject reaches is enough", async () => {
    const u = await seedUser("member");
    const watches = await team("closed");
    const runs = await team("closed");
    await seedSpaceMember({ spaceId: watches.id, userId: u, presetRole: "viewer" });
    await seedSpaceMember({ spaceId: runs.id, userId: u, presetRole: "operator" });
    const p = await personalOf(u);
    expect(await reaches(p, [watches.id, runs.id])).toBe(true);
    expect(await reaches(p, [watches.id])).toBe(false);
  });

  it("an org admin derives through every team space, a private one included", async () => {
    const admin = await seedUser("admin");
    const t = await team("private");
    expect(await reaches(await personalOf(admin), t.id)).toBe(true);
  });

  it("the subject must reach the team space too", async () => {
    const t = await team("open", "operator");
    const p = await personalOf(await seedUser("member"));
    expect(await reaches(p, t.id)).toBe(true);
    expect(await reaches(p, "spc_unrelated")).toBe(false);
  });

  it("a subject with no personalVia (a connection share) never reaches a personal space", async () => {
    const u = await seedUser("owner");
    await team("open", "operator");
    expect(await reaches(await personalOf(u), null)).toBe(false);
  });

  it("the home is always reached, with or without a derivation", async () => {
    const u = await seedUser("member");
    const p = await personalOf(u);
    expect(await reaches(p, null, { home: p })).toBe(true);
  });
});
