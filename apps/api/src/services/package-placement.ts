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
  type SQLWrapper,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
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

/** An offer to the organization (`org_package_offers`). Never both `none` and `false`. */
export type OrgOffer = {
  personalSpaces: OfferPersonalSpaces;
  allTeamSpaces: boolean;
};

export function orgOfferWire(offer: OrgOffer | null) {
  return offer === null
    ? null
    : { personal_spaces: offer.personalSpaces, all_team_spaces: offer.allTeamSpaces };
}

export type OfferSpaceKind = (typeof offerSpaceKinds)[number];
const offerSpaceKinds = ["team", "admin_personal", "member_personal"] as const;

const offerSpace = alias(spaces, "offer_space");
const spaceOwnerMembership = alias(organizationMembers, "space_owner_membership");

/** Is `space` a personal space whose owner is an owner or admin of its organization? */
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

/** The SQL twin of {@link offerReaches}, over `org_package_offers` joined to `offerSpace`. */
function offerReachesOfferSpaceSql() {
  return or(
    and(isNull(offerSpace.ownerUserId), eq(orgPackageOffers.allTeamSpaces, true)),
    and(isNotNull(offerSpace.ownerUserId), eq(orgPackageOffers.personalSpaces, "all")),
    and(eq(orgPackageOffers.personalSpaces, "admins"), adminPersonalSpaceSql(offerSpace)),
  );
}

export function offerReaches(offer: OrgOffer, kind: OfferSpaceKind): boolean {
  if (kind === "team") return offer.allTeamSpaces;
  if (kind === "admin_personal") return offer.personalSpaces !== "none";
  return offer.personalSpaces === "all";
}

export function offerReachesBeyond(a: OrgOffer | null, b: OrgOffer | null): boolean {
  return offerSpaceKinds.some(
    (kind) => a !== null && offerReaches(a, kind) && !(b !== null && offerReaches(b, kind)),
  );
}

/**
 * Does an offer of `packageId` (by default the outer `packages` row) reach `spaceId`? A correlated
 * EXISTS; either argument may be a column of the outer query.
 */
export function offerReachesSpaceSql(
  spaceId: string | AnyPgColumn,
  packageId: string | AnyPgColumn = packages.id,
) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgPackageOffers)
      .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
      .where(
        and(
          eq(offerSpace.id, spaceId),
          eq(orgPackageOffers.packageId, packageId),
          offerReachesOfferSpaceSql(),
        ),
      ),
  );
}

export async function listOrgOffers(
  orgId: string,
  packageIds?: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, OrgOffer>> {
  if (packageIds?.length === 0) return new Map();
  const rows = await executor
    .select({
      packageId: orgPackageOffers.packageId,
      personalSpaces: orgPackageOffers.personalSpaces,
      allTeamSpaces: orgPackageOffers.allTeamSpaces,
    })
    .from(orgPackageOffers)
    .where(
      and(
        eq(orgPackageOffers.orgId, orgId),
        packageIds ? inArray(orgPackageOffers.packageId, [...packageIds]) : undefined,
      ),
    );
  return new Map<string, OrgOffer>(rows.map(({ packageId, ...offer }) => [packageId, offer]));
}

export async function listOffersReachingSpace(
  spaceId: string,
  packageIds: readonly string[],
  executor: DbOrTx = db,
): Promise<Set<string>> {
  if (packageIds.length === 0) return new Set();
  const rows = await executor
    .select({ packageId: orgPackageOffers.packageId })
    .from(orgPackageOffers)
    .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
    .where(
      and(
        eq(offerSpace.id, spaceId),
        inArray(orgPackageOffers.packageId, [...packageIds]),
        offerReachesOfferSpaceSql(),
      ),
    );
  return new Set(rows.map((row) => row.packageId));
}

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

/** The spaces of `orgId` the package is placed in beyond its home and the deployment. */
export async function placedSpaceIds(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
): Promise<string[]> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.orgId, orgId),
        or(
          offerReachesSpaceSql(spaces.id, packageId),
          exists(
            executor
              .select({ one: sql`1` })
              .from(spacePackages)
              .where(placementRowJoin(packageId, spaces.id)),
          ),
        ),
      ),
    );
  return rows.map((row) => row.id);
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
export function placementRowJoin(packageId: string | AnyPgColumn, spaceId: string | AnyPgColumn) {
  return and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, spaceId));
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
 * Withdraw `packageId` from `spaceId`. Where an offer still reaches it, the row becomes an offer row
 * (`enabled` and settings kept) and schedules stay armed. The org boundary is the caller's.
 *
 * @returns whether a placement went, and the disabled schedules, whose jobs the
 *   caller removes once committed.
 */
export async function withdrawPlacement(
  tx: Tx,
  packageId: string,
  spaceId: string,
): Promise<{ removed: boolean; disabledScheduleIds: string[] }> {
  if ((await listOffersReachingSpace(spaceId, [packageId], tx)).has(packageId)) {
    const kept = await tx
      .update(spacePackages)
      .set({ placedByOffer: true, sharedBy: null })
      .where(and(placementRowJoin(packageId, spaceId), eq(spacePackages.placedByOffer, false)))
      .returning({ packageId: spacePackages.packageId });
    return { removed: kept.length > 0, disabledScheduleIds: [] };
  }
  const { removedSpaceIds, disabledScheduleIds } = await withdrawPlacements(tx, packageId, [
    spaceId,
  ]);
  return { removed: removedSpaceIds.length > 0, disabledScheduleIds };
}

/**
 * The one delete of `space_packages` rows. Schedules go off first, while a `spaceIds` subquery
 * still sees the rows; re-placing does not re-arm them. The caller removes their jobs once committed.
 */
export async function withdrawPlacements(
  tx: Tx,
  packageId: string,
  spaceIds: SQLWrapper | string[],
): Promise<{ removedSpaceIds: string[]; disabledScheduleIds: string[] }> {
  const disabledScheduleIds = await disableArmedSchedules(
    tx,
    and(eq(schedules.packageId, packageId), inArray(schedules.spaceId, spaceIds)),
  );
  const removed = await tx
    .delete(spacePackages)
    .where(and(eq(spacePackages.packageId, packageId), inArray(spacePackages.spaceId, spaceIds)))
    .returning({ spaceId: spacePackages.spaceId });
  return { removedSpaceIds: removed.map((row) => row.spaceId), disabledScheduleIds };
}
