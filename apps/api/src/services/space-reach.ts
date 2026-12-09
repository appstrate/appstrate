// SPDX-License-Identifier: Apache-2.0

/**
 * ONE rule for "does subject X (an offer, an OAuth client, a connection) reach space S": S is X's
 * home, an axis on covers S's kind, or S is one of X's chosen spaces. Never materialized; never
 * reads a role.
 */

import { asc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import {
  conflict,
  notFound,
  renderFieldPath,
  validationFailed,
  type ApiError,
  type ValidationFieldError,
} from "../lib/errors.ts";
import type { ReachAccessWire, TeamReachAccessWire } from "@appstrate/shared-types";

export const SPACE_KINDS = ["team", "personal"] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

export type ReachAxes = {
  allPersonalSpaces: boolean;
  allTeamSpaces: boolean;
};

export interface ReachSpace {
  id: string;
  kind: SpaceKind;
}

export function spaceKind(row: { ownerUserId: string | null }): SpaceKind {
  return row.ownerUserId === null ? "team" : "personal";
}

export function reachesKind(axes: ReachAxes, kind: SpaceKind): boolean {
  return kind === "team" ? axes.allTeamSpaces : axes.allPersonalSpaces;
}

/** A subject's whole access, as its `PUT …/access` states it: the axes and the chosen spaces. */
export interface ReachAccess extends ReachAxes {
  /** Sorted, unique; empty while `allTeamSpaces` is on. */
  spaceIds: string[];
}

/** The access of a subject without a personal axis (a connection). */
export type TeamReachAccess = Omit<ReachAccess, "allPersonalSpaces">;

/** An access on the wire (snake_case), the body its `PUT …/access` takes. */
export function reachAccessWire(access: ReachAccess): ReachAccessWire;
export function reachAccessWire(access: TeamReachAccess): TeamReachAccessWire;
export function reachAccessWire(
  access: TeamReachAccess & { allPersonalSpaces?: boolean },
): TeamReachAccessWire & { all_personal_spaces?: boolean } {
  return {
    ...(access.allPersonalSpaces === undefined
      ? {}
      : { all_personal_spaces: access.allPersonalSpaces }),
    all_team_spaces: access.allTeamSpaces,
    space_ids: access.spaceIds,
  };
}

/** A `PUT …/access` body as an access, its chosen spaces normalized. */
export function reachAccessFromBody(body: ReachAccessWire): ReachAccess;
export function reachAccessFromBody(body: TeamReachAccessWire): TeamReachAccess;
export function reachAccessFromBody(
  body: TeamReachAccessWire & { all_personal_spaces?: boolean },
): TeamReachAccess & { allPersonalSpaces?: boolean } {
  return normalizeAccess({
    ...(body.all_personal_spaces === undefined
      ? {}
      : { allPersonalSpaces: body.all_personal_spaces }),
    allTeamSpaces: body.all_team_spaces,
    spaceIds: body.space_ids,
  });
}

/** Is either axis on? An offer exists, a client is governed by the organization. */
export function hasAnyAxis(axes: ReachAxes): boolean {
  return axes.allPersonalSpaces || axes.allTeamSpaces;
}

export function normalizeAccess<A extends TeamReachAccess>(access: A): A {
  return { ...access, spaceIds: [...new Set(access.spaceIds)].sort() };
}

/** The access a body asks for, plus the stored chosen spaces it cannot name, kept. */
export function keepUnnameable<A extends TeamReachAccess>(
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
export function sameAccess<A extends TeamReachAccess & { allPersonalSpaces?: boolean }>(
  a: A,
  b: A,
): boolean {
  return (
    a.allPersonalSpaces === b.allPersonalSpaces &&
    a.allTeamSpaces === b.allTeamSpaces &&
    a.spaceIds.join() === b.spaceIds.join()
  );
}

/** Of `spaces` (the home left out), those an access change stopped and began to reach, by id. */
export function reachDiff<A extends TeamReachAccess & { allPersonalSpaces?: boolean }>(
  before: A,
  after: A,
  spaces: readonly ReachSpace[],
): { left: string[]; entered: string[] } {
  const reached = (access: A) =>
    new Set(
      spaces
        .filter(
          (space) =>
            reachesKind(
              { ...access, allPersonalSpaces: access.allPersonalSpaces ?? false },
              space.kind,
            ) || access.spaceIds.includes(space.id),
        )
        .map((space) => space.id),
    );
  const was = reached(before);
  const is = reached(after);
  const ids = spaces.map((space) => space.id).sort();
  return {
    left: ids.filter((id) => was.has(id) && !is.has(id)),
    entered: ids.filter((id) => is.has(id) && !was.has(id)),
  };
}

/**
 * {@link reachDiff} for an audit (RBAC §3.6): a personal space is never named by id in its
 * subject's home, so the personal spaces entered and left come apart from the team spaces.
 */
export function namedReachDiff<A extends TeamReachAccess & { allPersonalSpaces?: boolean }>(
  before: A,
  after: A,
  spaces: readonly ReachSpace[],
): { left: string[]; entered: string[]; unnamedLeft: string[]; unnamedEntered: string[] } {
  const { left, entered } = reachDiff(before, after, spaces);
  const personal = new Set(spaces.filter((space) => space.kind === "personal").map((s) => s.id));
  return {
    left: left.filter((id) => !personal.has(id)),
    entered: entered.filter((id) => !personal.has(id)),
    unnamedLeft: left.filter((id) => personal.has(id)),
    unnamedEntered: entered.filter((id) => personal.has(id)),
  };
}

/**
 * The one check of the `space_ids` of a `PUT …/access` body, shared by the three doors (a package,
 * an OAuth client, a connection): a space unknown to the organization, or one the caller cannot
 * name (`canName`, unless already stored: `stored`), is a 404; a personal space (it is entered only
 * through `all_personal_spaces`) or the subject's home (always reached) is a 400
 * `validation_failed` with one `space_ids[i]` problem per offender, coded `personal_space` or
 * `home_space`.
 */
export function assertAccessSpaceIds(
  spaceIds: readonly string[],
  check: {
    spaces: readonly ReachSpace[];
    homeSpaceId: string | null;
    canName: (spaceId: string) => boolean;
    stored?: readonly string[];
  },
): void {
  const kindOf = new Map(check.spaces.map((space) => [space.id, space.kind]));
  for (const spaceId of spaceIds) {
    if (!kindOf.has(spaceId) || !(check.canName(spaceId) || check.stored?.includes(spaceId))) {
      throw notFound(`Space '${spaceId}' not found`);
    }
  }
  const problems: ValidationFieldError[] = [];
  spaceIds.forEach((spaceId, index) => {
    const field = renderFieldPath(["space_ids", index]);
    if (kindOf.get(spaceId) === "personal") {
      problems.push({
        field,
        code: "personal_space",
        message: `Space '${spaceId}' is a personal space: a subject enters personal spaces only through all_personal_spaces`,
      });
    } else if (spaceId === check.homeSpaceId) {
      problems.push({
        field,
        code: "home_space",
        message: `Space '${spaceId}' is the home: it is always reached`,
      });
    }
  });
  if (problems.length > 0) throw validationFailed(problems);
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
  personal: SQLWrapper;
  team: SQLWrapper;
  /** The explicit per-space rows: does the subject hold one for `space`? */
  chosen?: (space: SQL) => SQL;
}

/** Does the subject reach `spaceId` (a value, or a column of the outer query)? Correlated. */
export function reachesSpaceSql(spaceId: string | SQLWrapper, subject: SqlReachSubject): SQL {
  const space = (column: string) => sql.raw(`reach_space.${column}`);
  const home = subject.home ? sql`${subject.home} = ${space("id")} OR ` : sql``;
  const chosen = subject.chosen ? sql` OR ${subject.chosen(sql`${space("id")}`)}` : sql``;
  return sql`EXISTS (SELECT 1 FROM ${spaces} reach_space
    WHERE reach_space.id = ${spaceId} AND reach_space.org_id = ${subject.org} AND (
      ${home}(${space("owner_user_id")} IS NOT NULL AND ${subject.personal})
      OR (${space("owner_user_id")} IS NULL AND ${subject.team})${chosen}))`;
}
