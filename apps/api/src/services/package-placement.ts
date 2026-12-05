// SPDX-License-Identifier: Apache-2.0

/**
 * PLACEMENT: where a package is, distinct from authority and activation
 * (RBAC spec §6.9, §6.10). Placed = homed here, holding a `space_packages` row
 * here, shipped with the deployment, or reached by an offer to the space's
 * organization (`offerReachesSpaceSql`).
 */

import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  offerPersonalSpacesValues,
  orgPackageOffers,
  organizationMembers,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import type { OfferPersonalSpaces } from "@appstrate/db/schema";
import { ORG_ROLES_WITH_FULL_ACCESS } from "@appstrate/core/permissions";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { disableSchedules } from "./schedules-naming-connection.ts";

/**
 * An offer to the organization (`org_package_offers`), on its two axes: the personal spaces it
 * reaches, and whether it reaches every team space. Never both `none` and `false`: that is no offer.
 */
export type OrgOffer = {
  personalSpaces: OfferPersonalSpaces;
  allTeamSpaces: boolean;
};

/** The offer as the wire names it. */
export function orgOfferWire(offer: OrgOffer | null) {
  return offer === null
    ? null
    : { personal_spaces: offer.personalSpaces, all_team_spaces: offer.allTeamSpaces };
}

/**
 * What decides whether an offer reaches a space: a team space, a personal space whose owner is an
 * owner or admin of the organization, or any other personal space.
 */
export type OfferSpaceKind = "team" | "admin_personal" | "member_personal";

const offerSpace = alias(spaces, "offer_space");
const spaceOwnerMembership = alias(organizationMembers, "space_owner_membership");

/**
 * Drizzle filter: is `space` (the `spaces` table or an alias of it) a personal space whose owner is
 * an owner or admin of its organization? The personal spaces an `admins` offer reaches.
 */
function adminPersonalSpaceSql(space: { orgId: AnyPgColumn; ownerUserId: AnyPgColumn }) {
  return and(
    isNotNull(space.ownerUserId),
    exists(
      db
        .select({ one: sql`1` })
        .from(spaceOwnerMembership)
        .where(
          and(
            eq(spaceOwnerMembership.orgId, space.orgId),
            eq(spaceOwnerMembership.userId, space.ownerUserId),
            inArray(spaceOwnerMembership.role, [...ORG_ROLES_WITH_FULL_ACCESS]),
          ),
        ),
    ),
  );
}

/**
 * Drizzle filter over `org_package_offers` joined to `offerSpace`: does the offer reach that space?
 * The SQL form of {@link offerReaches}.
 */
function offerReachesOfferSpaceSql() {
  return or(
    and(isNull(offerSpace.ownerUserId), eq(orgPackageOffers.allTeamSpaces, true)),
    and(isNotNull(offerSpace.ownerUserId), eq(orgPackageOffers.personalSpaces, "all")),
    and(eq(orgPackageOffers.personalSpaces, "admins"), adminPersonalSpaceSql(offerSpace)),
  );
}

/**
 * Does `offer` reach a space of `kind`? The in-memory twin of {@link offerReachesSpaceSql}: a team
 * space when the offer takes every team space, a personal space when it takes `all` of them, or
 * `admins` and the space's owner is an owner or admin of the organization.
 */
export function offerReaches(offer: OrgOffer, kind: OfferSpaceKind): boolean {
  if (kind === "team") return offer.allTeamSpaces;
  if (kind === "admin_personal") return offer.personalSpaces !== "none";
  return offer.personalSpaces === "all";
}

/** The offer as a space of `kind` sees it: itself when it reaches the space, `null` otherwise. */
export function offerReaching(offer: OrgOffer | null, kind: OfferSpaceKind): OrgOffer | null {
  return offer !== null && offerReaches(offer, kind) ? offer : null;
}

/**
 * Does offer `a` reach a space `b` does not, on either axis? `null` is no offer. Not a total order:
 * an offer to every team space and one to every personal space each reach beyond the other.
 */
export function offerReachesBeyond(a: OrgOffer | null, b: OrgOffer | null): boolean {
  if (a === null) return false;
  if (b === null) return true;
  // `offerPersonalSpacesValues` lists the values narrowest first.
  const personal = (value: OfferPersonalSpaces) => offerPersonalSpacesValues.indexOf(value);
  return (
    personal(a.personalSpaces) > personal(b.personalSpaces) || (a.allTeamSpaces && !b.allTeamSpaces)
  );
}

/**
 * Drizzle filter: does an offer to the organization of `spaceId` (`org_package_offers`) reach
 * that space, for the outer `packages` row? A correlated EXISTS, so no call site joins anything.
 * `spaceId` is a value or a column of the outer query. Reached = placed AND active there, unless
 * the space holds a row of its own.
 */
export function offerReachesSpaceSql(spaceId: string | AnyPgColumn) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgPackageOffers)
      .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
      .where(
        and(
          eq(offerSpace.id, spaceId),
          eq(orgPackageOffers.packageId, packages.id),
          offerReachesOfferSpaceSql(),
        ),
      ),
  );
}

const offerColumns = {
  packageId: orgPackageOffers.packageId,
  personalSpaces: orgPackageOffers.personalSpaces,
  allTeamSpaces: orgPackageOffers.allTeamSpaces,
};

function offerMap(
  rows: { packageId: string; personalSpaces: OfferPersonalSpaces; allTeamSpaces: boolean }[],
) {
  return new Map<string, OrgOffer>(
    rows.map(({ packageId, personalSpaces, allTeamSpaces }) => [
      packageId,
      { personalSpaces, allTeamSpaces },
    ]),
  );
}

/** The packages offered to `orgId` with each offer, narrowed to `packageIds` when given. */
export async function listOrgOffers(
  orgId: string,
  packageIds?: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, OrgOffer>> {
  if (packageIds?.length === 0) return new Map();
  const rows = await executor
    .select(offerColumns)
    .from(orgPackageOffers)
    .where(
      and(
        eq(orgPackageOffers.orgId, orgId),
        packageIds ? inArray(orgPackageOffers.packageId, [...packageIds]) : undefined,
      ),
    );
  return offerMap(rows);
}

/** The subset of `packageIds` an offer reaches in `spaceId`, with each offer: the in-memory twin's input. */
export async function listOffersReachingSpace(
  spaceId: string,
  packageIds: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, OrgOffer>> {
  if (packageIds.length === 0) return new Map();
  const rows = await executor
    .select(offerColumns)
    .from(orgPackageOffers)
    .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
    .where(
      and(
        eq(offerSpace.id, spaceId),
        inArray(orgPackageOffers.packageId, [...packageIds]),
        offerReachesOfferSpaceSql(),
      ),
    );
  return offerMap(rows);
}

/** Drizzle filter over `spaces`: does `offer` (to the space's organization) reach it? `false` without one. */
export function offerReachesSql(offer: OrgOffer | null): SQL {
  if (offer === null) return sql`false`;
  const personal =
    offer.personalSpaces === "all"
      ? isNotNull(spaces.ownerUserId)
      : offer.personalSpaces === "admins"
        ? adminPersonalSpaceSql(spaces)
        : undefined;
  return or(offer.allTeamSpaces ? isNull(spaces.ownerUserId) : undefined, personal) ?? sql`false`;
}

/** The spaces of `orgId` `offer` reaches: none without an offer. */
export async function spacesReachedBy(
  orgId: string,
  offer: OrgOffer | null,
  executor: DbOrTx = db,
): Promise<string[]> {
  if (offer === null) return [];
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), offerReachesSql(offer)));
  return rows.map((row) => row.id);
}

/** The personal spaces of `orgId` whose owner is an owner or admin of it: the `admin_personal` kind. */
export async function listAdminPersonalSpaceIds(
  orgId: string,
  executor: DbOrTx = db,
): Promise<Set<string>> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), adminPersonalSpaceSql(spaces)));
  return new Set(rows.map((row) => row.id));
}

/**
 * The spaces of `orgId` the package is placed in beyond its home and the
 * deployment: those an offer to the organization reaches, and those holding a row.
 */
export async function placedSpaceIds(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
): Promise<string[]> {
  const offer = (await listOrgOffers(orgId, [packageId], executor)).get(packageId) ?? null;
  const reached = await spacesReachedBy(orgId, offer, executor);
  const rows = await executor
    .select({ id: spacePackages.spaceId })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(and(eq(spacePackages.packageId, packageId), eq(spaces.orgId, orgId)));
  return [...new Set([...reached, ...rows.map((row) => row.id)])];
}

/**
 * Drizzle filter: is the package placed in `spaceId`? Needs a LEFT JOIN of
 * `spacePackages` on {@link placementRowJoin}; org and shadow filters are the caller's.
 */
export function placementReadFilter(spaceId: string | AnyPgColumn) {
  return or(
    eq(packages.source, "system"),
    isNotNull(spacePackages.packageId),
    eq(packages.homeSpaceId, spaceId),
    offerReachesSpaceSql(spaceId),
  );
}

/**
 * The ON clause every placement-aware query joins `spacePackages` with:
 * `(this package, THIS space)`. Dropping the space narrowing silently widens
 * "placed here" to "placed anywhere" (pinned by `package-placement-parity.test.ts`).
 * `spaceId` may be a column when each left row names its own space.
 */
export function placementRowJoin(packageIdColumn: AnyPgColumn, spaceId: string | AnyPgColumn) {
  return and(eq(spacePackages.packageId, packageIdColumn), eq(spacePackages.spaceId, spaceId));
}

/**
 * Is the package placed in any space other than `exceptSpaceId`? Used by the
 * personal-space sweeper (`services/spaces.ts`) to choose re-home over delete.
 * An offer to the organization counts whatever its reach: deleting a package
 * other spaces run through the offer would be worse than re-homing it. The org
 * boundary is the caller's.
 */
export async function isPlacedElsewhere(
  tx: DbOrTx,
  params: { packageId: string; exceptSpaceId: string },
): Promise<boolean> {
  const { packageId, exceptSpaceId } = params;
  const [row] = await tx
    .select({ spaceId: spacePackages.spaceId })
    .from(spacePackages)
    .where(and(eq(spacePackages.packageId, packageId), ne(spacePackages.spaceId, exceptSpaceId)))
    .limit(1);
  if (row) return true;
  const [offer] = await tx
    .select({ packageId: orgPackageOffers.packageId })
    .from(orgPackageOffers)
    .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
    .where(and(eq(offerSpace.id, exceptSpaceId), eq(orgPackageOffers.packageId, packageId)))
    .limit(1);
  return offer !== undefined;
}

/**
 * What a home move (`PUT …/home`) does to the placement it leaves; only the
 * home being left is a choice. Runs inside the caller's transaction.
 *
 * @returns `kept`: the previous home keeps a placement row of its own, decided here (false when
 *   `keep` is false, the home is a personal space, it held no row, or it is the new home); and the
 *   schedules {@link withdrawPlacement} disabled, whose jobs the caller removes once committed.
 */
export async function reconcilePlacementsAfterRehome(
  tx: Tx,
  params: {
    packageId: string;
    newHomeSpaceId: string;
    /**
     * The home being left. `keep: true` keeps its row; `keep: false` withdraws
     * it. A space with no row is withdrawn either way (its schedules go off), and
     * so is a personal space: outside its home it takes the offer only.
     */
    previousHome: { spaceId: string; keep: boolean };
  },
): Promise<{ kept: boolean; disabledScheduleIds: string[] }> {
  const { packageId, newHomeSpaceId, previousHome } = params;
  // A row in the home is never an offer row: it is the home's own, whatever it was before the move.
  await tx
    .update(spacePackages)
    .set({ placedByOffer: false })
    .where(and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, newHomeSpaceId)));
  if (previousHome.spaceId === newHomeSpaceId) return { kept: false, disabledScheduleIds: [] };
  if (previousHome.keep && !(await isPersonalSpace(tx, previousHome.spaceId))) {
    const [row] = await tx
      .select({ packageId: spacePackages.packageId })
      .from(spacePackages)
      .where(
        and(
          eq(spacePackages.packageId, packageId),
          eq(spacePackages.spaceId, previousHome.spaceId),
        ),
      )
      .limit(1);
    if (row) return { kept: true, disabledScheduleIds: [] };
  }
  const { disabledScheduleIds } = await withdrawPlacement(tx, packageId, previousHome.spaceId);
  return { kept: false, disabledScheduleIds };
}

/** Is `spaceId` a personal space (`spaces.owner_user_id` set)? Read inside the caller's transaction. */
export async function isPersonalSpace(tx: Tx, spaceId: string): Promise<boolean> {
  const [row] = await tx
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  return row?.ownerUserId != null;
}

/**
 * Disable, with `package_removed`, every armed schedule matching `where`,
 * locking them first. The one place a placement loss turns schedules off.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
 */
export async function disableArmedSchedules(tx: Tx, where: SQL | undefined): Promise<string[]> {
  const armed = await tx
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(where, eq(schedules.enabled, true)))
    .orderBy(asc(schedules.id))
    .for("update");
  const ids = armed.map((row) => row.id);
  await disableSchedules(tx, ids, "package_removed");
  return ids;
}

/**
 * Withdraw `packageId` from `spaceId`: the one delete of a `space_packages` row
 * (settings included). Every schedule of the package there is disabled with
 * `package_removed` in the same transaction; re-placing does not re-arm them.
 *
 * A package an offer still reaches in that space stays placed and active
 * there with no row, so the row is not deleted but turned into a decision about
 * the offer (`placed_by_offer`, `enabled` and settings kept, a sticky opt-out
 * included) and the schedules are left armed. A row that already was one is no
 * placement to withdraw. The org boundary is the caller's.
 *
 * @returns whether a placement went, and the disabled schedules, whose jobs the
 *   caller removes once committed.
 */
export async function withdrawPlacement(
  tx: Tx,
  packageId: string,
  spaceId: string,
): Promise<{ removed: boolean; disabledScheduleIds: string[] }> {
  const here = and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, spaceId));
  if ((await listOffersReachingSpace(spaceId, [packageId], tx)).has(packageId)) {
    const kept = await tx
      .update(spacePackages)
      .set({ placedByOffer: true, sharedBy: null })
      .where(and(here, eq(spacePackages.placedByOffer, false)))
      .returning({ packageId: spacePackages.packageId });
    return { removed: kept.length > 0, disabledScheduleIds: [] };
  }
  const removed = await tx.delete(spacePackages).where(here).returning({
    packageId: spacePackages.packageId,
  });
  const disabledScheduleIds = await disableArmedSchedules(
    tx,
    and(eq(schedules.packageId, packageId), eq(schedules.spaceId, spaceId)),
  );
  return { removed: removed.length > 0, disabledScheduleIds };
}
