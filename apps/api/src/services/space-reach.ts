// SPDX-License-Identifier: Apache-2.0

/**
 * ONE rule for "does subject X (an offer, an OAuth client, a connection) reach space S".
 *
 * A TEAM space S is reached when S is X's home, the team axis (`all_team_spaces`) is on, or S is
 * one of X's chosen spaces. A PERSONAL space P of user U is reached when P is X's home, or when
 * some team space T of the same organization where U holds `agents:run` is reached by X (for a
 * package: active in T, which the caller supplies as `personalVia`). Derived at read time, never
 * stored; a subject with no `personalVia` (a connection) never reaches a personal space but its
 * home.
 */

import { asc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { conflict, type ApiError } from "../lib/errors.ts";
import { teamSpacePermissionSql } from "../lib/space-role.ts";
import type { ReachAccessWire } from "@appstrate/shared-types";

export const SPACE_KINDS = ["team", "personal"] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

export type ReachAxes = {
  allTeamSpaces: boolean;
};

export interface ReachSpace {
  id: string;
  kind: SpaceKind;
}

export function spaceKind(row: { ownerUserId: string | null }): SpaceKind {
  return row.ownerUserId === null ? "team" : "personal";
}

/** Does the team axis alone reach the space row: a team space, the axis on (a personal one is derived, `reachesSpaceSql`). */
export function reachesByAxis(axes: ReachAxes, space: { ownerUserId: string | null }): boolean {
  return space.ownerUserId === null && axes.allTeamSpaces;
}

/** A subject's whole access, as its `PUT …/access` states it: the axis and the chosen spaces. */
export interface ReachAccess extends ReachAxes {
  /** Sorted, unique; empty while `allTeamSpaces` is on. */
  spaceIds: string[];
}

/** An access on the wire (snake_case), the body its `PUT …/access` takes. */
export function reachAccessWire(access: ReachAccess): ReachAccessWire {
  return { all_team_spaces: access.allTeamSpaces, space_ids: access.spaceIds };
}

/** A `PUT …/access` body as an access, its chosen spaces normalized. */
export function reachAccessFromBody(body: ReachAccessWire): ReachAccess {
  return normalizeAccess({ allTeamSpaces: body.all_team_spaces, spaceIds: body.space_ids });
}

/** Is the team axis on? An offer exists, a client is governed by the organization. */
export function hasAnyAxis(axes: ReachAxes): boolean {
  return axes.allTeamSpaces;
}

export function normalizeAccess<A extends ReachAccess>(access: A): A {
  return { ...access, spaceIds: [...new Set(access.spaceIds)].sort() };
}

/** The access a body asks for, plus the stored chosen spaces it cannot name, kept. */
export function keepUnnameable<A extends ReachAccess>(
  stored: readonly string[],
  requested: A,
  canName: (spaceId: string) => boolean,
): A {
  return normalizeAccess({
    ...requested,
    spaceIds: requested.allTeamSpaces
      ? []
      : [...stored.filter((id) => !canName(id)), ...requested.spaceIds],
  });
}

/** Do two normalized accesses say the same? */
export function sameAccess(a: ReachAccess, b: ReachAccess): boolean {
  return a.allTeamSpaces === b.allTeamSpaces && a.spaceIds.join() === b.spaceIds.join();
}

/**
 * Of the TEAM `spaces` (the home left out; personal spaces are derived, never listed), those an
 * access change stopped and began to reach, by id.
 */
export function reachDiff(
  before: ReachAccess,
  after: ReachAccess,
  spaces: readonly ReachSpace[],
): { left: string[]; entered: string[] } {
  const teams = spaces.filter((space) => space.kind === "team");
  const reached = (access: ReachAccess) =>
    new Set(
      teams
        .filter((space) => access.allTeamSpaces || access.spaceIds.includes(space.id))
        .map((space) => space.id),
    );
  const was = reached(before);
  const is = reached(after);
  const ids = teams.map((space) => space.id).sort();
  return {
    left: ids.filter((id) => was.has(id) && !is.has(id)),
    entered: ids.filter((id) => is.has(id) && !was.has(id)),
  };
}

export function spaceCoveredByAxis(spaceId: string, accessDoor: string): ApiError {
  return conflict(
    "space_covered_by_axis",
    `Space '${spaceId}' is reached by all_team_spaces: turn the axis off with ${accessDoor} to choose spaces one by one.`,
  );
}

export async function loadReachSpaces(orgId: string, executor: DbOrTx): Promise<ReachSpace[]> {
  const rows = await executor
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.orgId, orgId))
    .orderBy(asc(spaces.id));
  return rows.map((row) => ({ id: row.id, kind: spaceKind(row) }));
}

/** What reaches, as columns (or SQL) of the outer query. */
interface SqlReachSubject {
  /** The subject's organization: a space of another one is never reached. */
  org: SQLWrapper;
  home?: SQLWrapper;
  team: SQLWrapper;
  /** The explicit per-space rows: does the subject hold one for `space`? */
  chosen?: (space: SQL) => SQL;
  /**
   * Does the subject reach (a package: is it active in) the team space `teamSpace` (a column of
   * the outer query)? Absent: the subject reaches no personal space but its home.
   */
  personalVia?: (teamSpace: SQL) => SQL;
}

/**
 * Is the personal space `personal` (columns `owner_user_id`, `org_id`) served through a team
 * space of its organization where its owner holds `agents:run` and `via` holds? Correlated.
 */
export function personalDerivedSql(personal: string, via: (teamSpace: SQL) => SQL): SQL {
  const owner = sql.raw(`${personal}.owner_user_id`);
  const t = (column: string) => sql.raw(`derive_team.${column}`);
  return sql`EXISTS (SELECT 1 FROM ${spaces} derive_team
    WHERE derive_team.org_id = ${sql.raw(`${personal}.org_id`)} AND derive_team.owner_user_id IS NULL
      AND ${teamSpacePermissionSql(
        owner,
        {
          id: t("id"),
          orgId: t("org_id"),
          visibility: t("visibility"),
          defaultRole: t("default_role"),
        },
        "agents:run",
      )}
      AND ${via(sql`derive_team.id`)})`;
}

/** Does the subject reach `spaceId` (a value, or a column of the outer query)? Correlated. */
export function reachesSpaceSql(spaceId: string | SQLWrapper, subject: SqlReachSubject): SQL {
  const space = (column: string) => sql.raw(`reach_space.${column}`);
  const home = subject.home ? sql`${subject.home} = ${space("id")} OR ` : sql``;
  const chosen = subject.chosen ? sql` OR ${subject.chosen(sql`${space("id")}`)}` : sql``;
  const personal = subject.personalVia
    ? sql` OR (${space("owner_user_id")} IS NOT NULL AND ${personalDerivedSql("reach_space", subject.personalVia)})`
    : sql``;
  return sql`EXISTS (SELECT 1 FROM ${spaces} reach_space
    WHERE reach_space.id = ${spaceId} AND reach_space.org_id = ${subject.org} AND (
      ${home}(${space("owner_user_id")} IS NULL AND ${subject.team})${chosen}${personal}))`;
}
