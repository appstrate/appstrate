// SPDX-License-Identifier: Apache-2.0

/**
 * The personal-space branch of `reachesSpaceSql`: the personal space of U reaches X through a team
 * space T of the organization where U holds `agents:run` and X reaches T (`personalVia`), plus X's
 * home. Derived at read time; a subject without `personalVia` (a connection) never derives.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { user as userTable } from "@appstrate/db/schema";
import type { OrgRole, SpaceVisibility } from "@appstrate/core/permissions";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { addOrgMember, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedSpace, seedSpaceGrant, seedSpaceMember } from "../../helpers/seed.ts";
import { reachesSpaceSql } from "../../../src/services/space-reach.ts";

getTestApp();

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext();
});

async function seedUser(orgRole: OrgRole | null): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(userTable).values({
    id,
    name: "Derived",
    email: `derived-${id}@test.com`,
    emailVerified: false,
    realm: "platform",
  });
  if (orgRole) await addOrgMember(ctx.orgId, id, orgRole);
  return id;
}

async function personalOf(ownerUserId: string): Promise<string> {
  return (await seedSpace({ orgId: ctx.orgId, name: "Mine", ownerUserId, visibility: "private" }))
    .id;
}

function team(visibility: SpaceVisibility = "open", defaultRole = "viewer") {
  return seedSpace({
    orgId: ctx.orgId,
    name: "Team",
    visibility,
    defaultRole: defaultRole as "viewer",
  });
}

/** A subject that reaches the team space `via` only (a package active there), with no home. */
async function reaches(personalId: string, via: string | null, home?: string): Promise<boolean> {
  const subject = {
    org: sql`${ctx.orgId}::uuid`,
    ...(home ? { home: sql`${home}::text` } : {}),
    team: sql`false`,
    ...(via === null ? {} : { personalVia: (t: SQL) => sql`${t} = ${via}::text` }),
  };
  const [hit] = await db
    .select({ ok: sql<boolean>`${reachesSpaceSql(personalId, subject)}` })
    .from(sql`(SELECT 1) one`);
  return hit!.ok;
}

describe("a personal space derives through a team space where its owner can run", () => {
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

  it("a custom role holding agents:run in T: derived", async () => {
    const u = await seedUser("member");
    const t = await team("closed");
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: t.id,
      userId: u,
      permissions: ["agents:run"],
    });
    expect(await reaches(await personalOf(u), t.id)).toBe(true);
  });

  it("an explicit row without run in an open space whose default grants it: not derived", async () => {
    const u = await seedUser("member");
    const t = await team("open", "operator");
    await seedSpaceMember({ spaceId: t.id, userId: u, presetRole: "viewer" });
    expect(await reaches(await personalOf(u), t.id)).toBe(false);
  });

  it("an open space's default role derives for a member, never for a guest", async () => {
    const t = await team("open", "operator");
    const member = await seedUser("member");
    const guest = await seedUser("guest");
    expect(await reaches(await personalOf(member), t.id)).toBe(true);
    expect(await reaches(await personalOf(guest), t.id)).toBe(false);
  });

  it("a guest derives only through an explicit row", async () => {
    const guest = await seedUser("guest");
    const t = await team("closed");
    const p = await personalOf(guest);
    expect(await reaches(p, t.id)).toBe(false);
    await seedSpaceMember({ spaceId: t.id, userId: guest, presetRole: "operator" });
    expect(await reaches(p, t.id)).toBe(true);
  });

  it("an org admin derives through every team space, a private one included", async () => {
    const admin = await seedUser("admin");
    const t = await team("private");
    expect(await reaches(await personalOf(admin), t.id)).toBe(true);
  });

  it("an orphaned personal space (owner left the organization) derives nothing", async () => {
    const u = await seedUser(null);
    const t = await team("open", "operator");
    await seedSpaceMember({ spaceId: t.id, userId: u, presetRole: "operator" });
    expect(await reaches(await personalOf(u), t.id)).toBe(true);
    const gone = await seedUser(null);
    expect(await reaches(await personalOf(gone), t.id)).toBe(false);
  });

  it("the subject must reach the team space too", async () => {
    const u = await seedUser("member");
    const t = await team("open", "operator");
    const other = await team("open", "operator");
    expect(await reaches(await personalOf(u), other.id)).toBe(true);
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
    expect(await reaches(p, null, p)).toBe(true);
  });
});
