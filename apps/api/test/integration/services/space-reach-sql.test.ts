// SPDX-License-Identifier: Apache-2.0

/**
 * `reachesSpaceSql`, the one reach rule of the queries, against hand-written expectations: the
 * home, each axis on its own kind of space, the chosen spaces, and never a space of another
 * organization.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedSpace } from "../../helpers/seed.ts";
import { seedSpaceKinds } from "../../helpers/offer-reach-fixtures.ts";
import { loadReachSpaces, reachesSpaceSql } from "../../../src/services/space-reach.ts";

getTestApp();

type Name = "team" | "otherTeam" | "personal" | "foreign";
let orgId: string;
let ids: Record<Name, string>;

beforeEach(async () => {
  await truncateAll();
  const ctx = await createTestContext({ orgSlug: "reach-sql" });
  orgId = ctx.orgId;
  const { team, personal } = await seedSpaceKinds(ctx);
  const otherTeam = (await seedSpace({ orgId, name: "Other team" })).id;
  const foreign = (await createTestContext({ orgSlug: "reach-sql-other" })).defaultSpaceId;
  ids = { team, otherTeam, personal, foreign };
});

const literal = (value: boolean): SQL => sql.raw(value ? "TRUE" : "FALSE");

interface Subject {
  personal?: boolean;
  team?: boolean;
  home?: Name;
  chosen?: Name[];
}

async function reached(subject: Subject): Promise<string[]> {
  const chosen = (subject.chosen ?? []).map((name) => ids[name]);
  const rows = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      reachesSpaceSql(spaces.id, {
        org: sql`${orgId}`,
        home: subject.home === undefined ? undefined : sql`${ids[subject.home]}`,
        personal: literal(subject.personal ?? false),
        team: literal(subject.team ?? false),
        chosen:
          chosen.length === 0
            ? undefined
            : (space) =>
                sql`${space} IN (${sql.join(
                  chosen.map((id) => sql`${id}`),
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
  ["the personal axis", { personal: true }, ["personal"]],
  ["the team axis", { team: true }, ["team", "otherTeam"]],
  ["both axes", { personal: true, team: true }, ["team", "otherTeam", "personal"]],
  ["a chosen team space", { chosen: ["otherTeam"] }, ["otherTeam"]],
  [
    "a chosen personal space (which kinds is the writer's rule)",
    { chosen: ["personal"] },
    ["personal"],
  ],
  ["a chosen space of another organization", { chosen: ["foreign"] }, []],
  [
    "the team axis and a personal home",
    { team: true, home: "personal" },
    ["team", "otherTeam", "personal"],
  ],
  [
    "the personal axis, a team home and a chosen team space",
    { personal: true, home: "team", chosen: ["otherTeam"] },
    ["team", "otherTeam", "personal"],
  ],
];

describe("reachesSpaceSql", () => {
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
