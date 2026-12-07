// SPDX-License-Identifier: Apache-2.0

/**
 * ONE rule for "does subject X reach space S": X is the home of S, or S is a personal space and the
 * personal axis admits it (`all`; `admins` when the space's owner is an owner or admin of the
 * organization), or S is a team space and the team axis is on, or S is one of X's chosen spaces
 * (which kinds of space may be chosen is the writer's rule: a client or an offer chooses team spaces
 * only, a connection may be shared into a personal space). An
 * offer (`org_package_offers`), an OAuth client (`integration_oauth_clients`) and a connection
 * (`integration_connections`) all reach spaces this way; none materializes it.
 *
 * {@link reachesSpaceSql} for the queries, {@link reachesSpace} / {@link reachesKind} for callers
 * holding the rows. Both always keep to the space's own organization.
 */

import { asc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { organizationMembers, spaces, type OfferPersonalSpaces } from "@appstrate/db/schema";
import { ORG_ROLES_WITH_FULL_ACCESS } from "@appstrate/core/permissions";
import type { DbOrTx } from "../lib/db-helpers.ts";

/** A space as an axis reads it: a team space, or a personal space of an admin or of a member. */
export const SPACE_KINDS = ["team", "admin_personal", "member_personal"] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

/** The two axes. `admins`: the personal spaces of the organization's owners and admins only. */
export interface ReachAxes {
  personalSpaces: OfferPersonalSpaces;
  allTeamSpaces: boolean;
}

/** What reaches: the axes, and optionally a home and the team spaces chosen one by one. */
export interface ReachSubject extends ReachAxes {
  homeSpaceId?: string | null;
  spaceIds?: readonly string[];
}

/**
 * A space of an organization with its kind, for in-memory reach. A client's axes know no `admins`,
 * so {@link loadReachSpaces} reads every personal space as `member_personal`.
 */
export interface ReachSpace {
  id: string;
  kind: SpaceKind;
}

/** Do the axes alone reach a space of this kind? */
export function reachesKind(axes: ReachAxes, kind: SpaceKind): boolean {
  if (kind === "team") return axes.allTeamSpaces;
  if (kind === "admin_personal") return axes.personalSpaces !== "none";
  return axes.personalSpaces === "all";
}

/** The in-memory twin of {@link reachesSpaceSql}. */
export function reachesSpace(subject: ReachSubject, space: ReachSpace): boolean {
  if (subject.homeSpaceId === space.id) return true;
  if (reachesKind(subject, space.kind)) return true;
  return subject.spaceIds?.includes(space.id) ?? false;
}

/** The spaces of `orgId` with their kind, for in-memory reach. */
export async function loadReachSpaces(orgId: string, executor: DbOrTx): Promise<ReachSpace[]> {
  const rows = await executor
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.orgId, orgId))
    .orderBy(asc(spaces.id));
  return rows.map((row) => ({
    id: row.id,
    kind: row.ownerUserId === null ? "team" : "member_personal",
  }));
}

/** Is the space a personal space whose owner is an owner or admin of its organization? */
export function adminPersonalSpaceSql(space: { orgId: SQLWrapper; ownerUserId: SQLWrapper }): SQL {
  return sql`(${space.ownerUserId} IS NOT NULL AND EXISTS (
    SELECT 1 FROM ${organizationMembers} reach_member
    WHERE reach_member.org_id = ${space.orgId} AND reach_member.user_id = ${space.ownerUserId}
    AND reach_member.role IN (${sql.join(
      ORG_ROLES_WITH_FULL_ACCESS.map((role) => sql`${role}`),
      sql`, `,
    )})))`;
}

/** What reaches, as columns (or SQL) of the outer query. */
export interface SqlReachSubject {
  /** The subject's organization: a space of another one is never reached. */
  org: SQLWrapper;
  home?: SQLWrapper;
  /** `none` | `admins` | `all`. */
  personal: SQLWrapper;
  /** A boolean. */
  team: SQLWrapper;
  /** The explicit per-space rows: does the subject hold one for `space`? */
  chosen?: (space: SQL) => SQL;
}

/**
 * Does the subject reach `spaceId` (a value, or a column of the outer query)? A correlated
 * predicate, joined to the space on the subject's organization.
 */
export function reachesSpaceSql(spaceId: string | SQLWrapper, subject: SqlReachSubject): SQL {
  const space = (column: string) => sql.raw(`reach_space.${column}`);
  const home = subject.home ? sql`${subject.home} = ${space("id")} OR ` : sql``;
  const chosen = subject.chosen ? sql` OR ${subject.chosen(sql`${space("id")}`)}` : sql``;
  return sql`EXISTS (SELECT 1 FROM ${spaces} reach_space
    WHERE reach_space.id = ${spaceId} AND reach_space.org_id = ${subject.org} AND (
      ${home}(${space("owner_user_id")} IS NOT NULL AND (${subject.personal} = 'all' OR (${subject.personal} = 'admins' AND ${adminPersonalSpaceSql({ orgId: space("org_id"), ownerUserId: space("owner_user_id") })})))
      OR (${space("owner_user_id")} IS NULL AND ${subject.team})${chosen}))`;
}
