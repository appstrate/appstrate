// SPDX-License-Identifier: Apache-2.0

/**
 * `reachesSpaceSql`, the one reach rule of the queries, against hand-written expectations: the
 * home, the team axis, the chosen spaces, a personal space derived from the team spaces its owner
 * may run agents in, and never a space of another organization.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext } from "../../helpers/auth.ts";
import { seedSpace, seedSpaceGrant } from "../../helpers/seed.ts";
import { seedSpaceKinds } from "../../helpers/offer-reach-fixtures.ts";
import { loadReachSpaces, reachesSpaceSql } from "../../../src/services/space-reach.ts";

getTestApp();

type Name = "team" | "otherTeam" | "personal" | "foreign";
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let orgId: string;
let ids: Record<Name, string>;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "reach-sql" });
  orgId = ctx.orgId;
  const { team, personal } = await seedSpaceKinds(ctx);
  const otherTeam = (await seedSpace({ orgId, name: "Other team" })).id;
  const foreign = (await createTestContext({ orgSlug: "reach-sql-other" })).defaultSpaceId;
  ids = { team, otherTeam, personal, foreign };
});

const literal = (value: boolean): SQL => sql.raw(value ? "TRUE" : "FALSE");

interface Subject {
  team?: boolean;
  home?: Name;
  chosen?: Name[];
  /** The team spaces the subject reaches for a personal space's owner (`personalVia`). */
  via?: Name[];
}

async function reached(subject: Subject): Promise<string[]> {
  const chosen = (subject.chosen ?? []).map((name) => ids[name]);
  const via = subject.via?.map((name) => ids[name]);
  const rows = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      reachesSpaceSql(spaces.id, {
        org: sql`${orgId}`,
        home: subject.home === undefined ? undefined : sql`${ids[subject.home]}`,
        team: literal(subject.team ?? false),
        chosen:
          chosen.length === 0
            ? undefined
            : (space) =>
                sql`${space} IN (${sql.join(
                  chosen.map((id) => sql`${id}`),
                  sql`, `,
                )})`,
        personalVia:
          via === undefined
            ? undefined
            : (teamSpace) =>
                sql`${teamSpace} IN (${sql.join(
                  via.map((id) => sql`${id}`),
                  sql`, `,
                )})`,
      }),
    );
  return rows.map((row) => row.id).sort();
}

const CASES: [string, Subject, Name[]][] = [
  ["no axis, no home, nothing chosen", {}, []],
  ["the home alone (team)", { home: "team" }, ["team"]],
  ["the home alone (personal)", { home: "personal" }, ["personal"]],
  ["a home in another organization", { home: "foreign" }, []],
  ["the team axis", { team: true }, ["team", "otherTeam"]],
  ["a chosen team space", { chosen: ["otherTeam"] }, ["otherTeam"]],
  ["a chosen space of another organization", { chosen: ["foreign"] }, []],
  [
    "the team axis and a personal home",
    { team: true, home: "personal" },
    ["team", "otherTeam", "personal"],
  ],
  ["no personalVia: a personal space is never derived", { team: true }, ["team", "otherTeam"]],
];

describe("reachesSpaceSql", () => {
  it("derives a personal space through the team spaces its owner may run agents in, never through others", async () => {
    const owner = await memberContext(ctx, "member");
    const personalOf = (
      await seedSpace({ orgId, name: "Mine", ownerUserId: owner.user.id, visibility: "private" })
    ).id;
    const runs = (await seedSpace({ orgId, name: "Runs", visibility: "private" })).id;
    const watches = (await seedSpace({ orgId, name: "Watches", visibility: "private" })).id;
    await seedSpaceGrant({
      orgId,
      spaceId: runs,
      userId: owner.user.id,
      permissions: ["agents:run"],
    });
    const through = async (...teams: string[]) =>
      (
        await db
          .select({
            ok: sql<boolean>`${reachesSpaceSql(personalOf, {
              org: sql`${orgId}`,
              team: literal(false),
              personalVia: (teamSpace) =>
                sql`${teamSpace} IN (${sql.join(
                  teams.map((id) => sql`${id}`),
                  sql`, `,
                )})`,
            })}`,
          })
          .from(sql`(SELECT 1) one`)
      )[0]!.ok;
    expect(await through(runs)).toBe(true);
    expect(await through(watches)).toBe(false);
    expect(await through(watches, runs)).toBe(true);
  });

  it("the organization holds exactly the spaces the table names", async () => {
    expect((await loadReachSpaces(orgId, db)).map((space) => space.id)).toEqual(
      [ids.team, ids.otherTeam, ids.personal].sort(),
    );
  });

  for (const [label, subject, expected] of CASES) {
    it(label, async () => {
      expect(await reached(subject)).toEqual(expected.map((name) => ids[name]).sort());
    });
  }
});
