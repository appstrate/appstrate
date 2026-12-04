// SPDX-License-Identifier: Apache-2.0

/**
 * PLACEMENT: where a package is, distinct from authority and activation
 * (RBAC spec §6.9, §6.10). Placed = homed here, holding a `space_packages` row
 * here, shipped with the deployment, or reached by an offer to the space's
 * organization (`offerReachesSpaceSql`).
 */

import { and, asc, eq, exists, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  orgOfferModeValues,
  orgPackageOffers,
  organizationMembers,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import type { OrgOfferMode } from "@appstrate/db/schema";
import { ORG_ROLES_WITH_FULL_ACCESS } from "@appstrate/core/permissions";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { disableSchedules } from "./schedules-naming-connection.ts";

const offerSpace = alias(spaces, "offer_space");
const spaceOwnerMembership = alias(organizationMembers, "space_owner_membership");

/**
 * Drizzle filter: is `space` (the `spaces` table or an alias of it) a personal space whose owner is
 * an owner or admin of its organization? The spaces an `on_for_admins` offer reaches.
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

/** Drizzle filter over `org_package_offers` joined to `offerSpace`: does the offer's mode reach that space? */
function modeReachesOfferSpaceSql() {
  return or(
    eq(orgPackageOffers.mode, "on_by_default"),
    and(eq(orgPackageOffers.mode, "on_for_admins"), adminPersonalSpaceSql(offerSpace)),
  );
}

/**
 * Does an offer in `mode` reach a space? The in-memory twin of {@link offerReachesSpaceSql}:
 * `on_by_default` reaches every space of the organization, `on_for_admins` the personal spaces of
 * its owners and admins (`adminPersonal`, read with {@link spacesReachedBy}). Returns the mode
 * when it does, `null` when it does not or there is no offer.
 */
export function offerReaching(
  mode: OrgOfferMode | null,
  adminPersonal: boolean,
): OrgOfferMode | null {
  if (mode === "on_for_admins") return adminPersonal ? mode : null;
  return mode;
}

/**
 * How far an offer in `mode` reaches, for comparing two offers: 0 without an offer, then the
 * mode's position in `orgOfferModeValues`, which lists the modes narrowest first, so each mode
 * reaches every space the modes before it reach.
 */
export function offerReachRank(mode: OrgOfferMode | null | undefined): number {
  return mode == null ? 0 : orgOfferModeValues.indexOf(mode) + 1;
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
          modeReachesOfferSpaceSql(),
        ),
      ),
  );
}

/** The packages offered to `orgId` with the mode of each offer, narrowed to `packageIds` when given. */
export async function listOrgOffers(
  orgId: string,
  packageIds?: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, OrgOfferMode>> {
  if (packageIds?.length === 0) return new Map();
  const rows = await executor
    .select({ packageId: orgPackageOffers.packageId, mode: orgPackageOffers.mode })
    .from(orgPackageOffers)
    .where(
      and(
        eq(orgPackageOffers.orgId, orgId),
        packageIds ? inArray(orgPackageOffers.packageId, [...packageIds]) : undefined,
      ),
    );
  return new Map(rows.map((row) => [row.packageId, row.mode]));
}

/** The subset of `packageIds` an offer reaches in `spaceId`, with each offer's mode: the in-memory twin's input. */
export async function listOffersReachingSpace(
  spaceId: string,
  packageIds: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, OrgOfferMode>> {
  if (packageIds.length === 0) return new Map();
  const rows = await executor
    .select({ packageId: orgPackageOffers.packageId, mode: orgPackageOffers.mode })
    .from(orgPackageOffers)
    .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
    .where(
      and(
        eq(offerSpace.id, spaceId),
        inArray(orgPackageOffers.packageId, [...packageIds]),
        modeReachesOfferSpaceSql(),
      ),
    );
  return new Map(rows.map((row) => [row.packageId, row.mode]));
}

/** Drizzle filter over `spaces`: does an offer in `mode` to the space's organization reach it? */
export function offerModeReachesSql(mode: OrgOfferMode | null): SQL {
  if (mode === null) return sql`false`;
  return mode === "on_for_admins" ? adminPersonalSpaceSql(spaces)! : sql`true`;
}

/** The spaces of `orgId` an offer in `mode` reaches: none without an offer. */
export async function spacesReachedBy(
  orgId: string,
  mode: OrgOfferMode | null,
  executor: DbOrTx = db,
): Promise<string[]> {
  if (mode === null) return [];
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), offerModeReachesSql(mode)));
  return rows.map((row) => row.id);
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
  const mode = (await listOrgOffers(orgId, [packageId], executor)).get(packageId) ?? null;
  const reached = await spacesReachedBy(orgId, mode, executor);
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
 * An offer to the organization counts whatever its audience: deleting a package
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
