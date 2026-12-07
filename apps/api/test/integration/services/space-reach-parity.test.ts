// SPDX-License-Identifier: Apache-2.0

/**
 * The reach rule is stated twice (`services/space-reach.ts`): `reachesSpaceSql` for the queries,
 * `reachesSpace` over `loadReachSpaces` for the callers holding the rows. Every subject shape —
 * the home, the chosen spaces, each axis — is asked of a team space, a personal space and a space
 * of another organization, and the two forms must name the same spaces.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedSpaceKinds } from "../../helpers/offer-reach-fixtures.ts";
import {
  loadReachSpaces,
  reachesSpace,
  reachesSpaceSql,
  type ReachAxes,
} from "../../../src/services/space-reach.ts";

getTestApp();

let orgId: string;
let team: string;
let personal: string;
let foreign: string;

beforeEach(async () => {
  await truncateAll();
  const ctx = await createTestContext({ orgSlug: "reach-parity" });
  orgId = ctx.orgId;
  ({ team, personal } = await seedSpaceKinds(ctx));
  foreign = (await createTestContext({ orgSlug: "reach-parity-other" })).defaultSpaceId;
});

const AXES: ReachAxes[] = [false, true].flatMap((allPersonalSpaces) =>
  [false, true].map((allTeamSpaces) => ({ allPersonalSpaces, allTeamSpaces })),
);

const literal = (value: boolean): SQL => sql.raw(value ? "TRUE" : "FALSE");

async function reachedInSql(subject: {
  axes: ReachAxes;
  homeSpaceId: string | null;
  spaceIds: string[];
}): Promise<string[]> {
  const { axes, homeSpaceId, spaceIds } = subject;
  const rows = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      reachesSpaceSql(spaces.id, {
        org: sql`${orgId}`,
        home: homeSpaceId === null ? undefined : sql`${homeSpaceId}`,
        personal: literal(axes.allPersonalSpaces),
        team: literal(axes.allTeamSpaces),
        chosen:
          spaceIds.length === 0
            ? undefined
            : (space) =>
                sql`${space} IN (${sql.join(
                  spaceIds.map((id) => sql`${id}`),
                  sql`, `,
                )})`,
      }),
    );
  return rows.map((row) => row.id).sort();
}

describe("reachesSpace and reachesSpaceSql name the same spaces", () => {
  it("for every axis, home and chosen space, and never a space of another organization", async () => {
    const inOrg = await loadReachSpaces(orgId, db);
    const homes = [null, team, personal, foreign];
    const choices = [[], [team], [personal], [foreign], [team, personal]];
    for (const axes of AXES) {
      for (const homeSpaceId of homes) {
        for (const spaceIds of choices) {
          const subject = { ...axes, homeSpaceId, spaceIds };
          const inMemory = inOrg
            .filter((space) => reachesSpace(subject, space))
            .map((space) => space.id)
            .sort();
          const label = JSON.stringify({ axes, homeSpaceId, spaceIds });
          expect(await reachedInSql({ axes, homeSpaceId, spaceIds }), label).toEqual(inMemory);
          expect(inMemory, label).not.toContain(foreign);
        }
      }
    }
  });
});
