// SPDX-License-Identifier: Apache-2.0

/**
 * PLACEMENT: where a package is, distinct from authority and activation
 * (RBAC spec §6.9, §6.10). Placed = homed here, holding a `space_packages` row
 * here, shipped with the deployment, or reached by an offer to the space's
 * organization (`offerReachesSpaceSql`).
 */

import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { lockOrganizationRow, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { disableSchedules } from "./schedules-naming-connection.ts";
import { reachesKind, reachesSpaceSql, SPACE_KINDS, type ReachAxes } from "./space-reach.ts";

/** An offer to the organization (`org_package_offers`). Never both axes false. */
export type OrgOffer = ReachAxes;

/** Does `a` reach a kind of space `b` does not? Offers are compared kind by kind. */
export function offerReachesBeyond(a: OrgOffer | null, b: OrgOffer | null): boolean {
  return SPACE_KINDS.some(
    (kind) => a !== null && reachesKind(a, kind) && !(b !== null && reachesKind(b, kind)),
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
      .where(
        and(
          eq(orgPackageOffers.packageId, packageId),
          reachesSpaceSql(spaceId, {
            org: orgPackageOffers.orgId,
            personal: orgPackageOffers.allPersonalSpaces,
            team: orgPackageOffers.allTeamSpaces,
          }),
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
      allPersonalSpaces: orgPackageOffers.allPersonalSpaces,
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

/** The subset of `packageIds` an offer reaches `spaceId` with. */
export async function listOffersReachingSpace(
  spaceId: string,
  packageIds: readonly string[],
  executor: DbOrTx = db,
): Promise<Set<string>> {
  if (packageIds.length === 0) return new Set();
  const rows = await executor
    .select({ id: packages.id })
    .from(packages)
    .where(and(inArray(packages.id, [...packageIds]), offerReachesSpaceSql(spaceId)));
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
 * Is the package placed in any space of `orgId` other than `exceptSpaceId`? The personal-space
 * sweeper (`services/spaces.ts`) re-homes rather than deletes; an offer counts whatever its reach.
 */
export async function isPlacedElsewhere(
  tx: DbOrTx,
  params: { orgId: string; packageId: string; exceptSpaceId: string },
): Promise<boolean> {
  const { orgId, packageId, exceptSpaceId } = params;
  const [row] = await tx
    .select({ spaceId: spacePackages.spaceId })
    .from(spacePackages)
    .where(and(eq(spacePackages.packageId, packageId), ne(spacePackages.spaceId, exceptSpaceId)))
    .limit(1);
  if (row) return true;
  return (await listOrgOffers(orgId, [packageId], tx)).has(packageId);
}

/**
 * What a home move (`PUT …/home`) does to the placement it leaves; only the
 * home being left is a choice. Runs inside the caller's transaction.
 *
 * @returns `kept`: `true` when the previous home keeps a placement row of its own (only with `keep`,
 *   in a team space the offer does not reach, holding a row); `"offer"` when an offer reaches it, so
 *   it keeps the package through the offer (its row, if any, an offer row); otherwise `false`, a
 *   withdrawal. And the schedules {@link withdrawPlacement} disabled, whose jobs the caller removes
 *   once committed.
 */
export async function reconcilePlacementsAfterRehome(
  tx: Tx,
  params: {
    orgId: string;
    packageId: string;
    newHomeSpaceId: string;
    previousHome: { spaceId: string; keep: boolean };
  },
): Promise<{ kept: boolean | "offer"; disabledScheduleIds: string[] }> {
  const { orgId, packageId, newHomeSpaceId, previousHome } = params;
  // Before any row lock: a reach writer holds the organization row while it edits rows.
  await lockOrganizationRow(tx, orgId, "share");
  await normalizeHomeRow(tx, packageId, newHomeSpaceId);
  if (previousHome.spaceId === newHomeSpaceId) return { kept: false, disabledScheduleIds: [] };
  if (previousHome.keep) {
    // Outside its home a personal space takes the offer only, and no space is chosen beside the
    // offer's reach: there {@link withdrawPlacement} makes the row an offer row.
    const [row] = await tx
      .select({ packageId: spacePackages.packageId })
      .from(spacePackages)
      .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
      .where(
        and(
          eq(spacePackages.packageId, packageId),
          eq(spacePackages.spaceId, previousHome.spaceId),
          isNull(spaces.ownerUserId),
          not(offerReachesSpaceSql(spaces.id, packageId)),
        ),
      )
      .limit(1);
    if (row) return { kept: true, disabledScheduleIds: [] };
  }
  const { offerSpaceIds, disabledScheduleIds } = await withdrawPlacement(tx, orgId, packageId, [
    previousHome.spaceId,
  ]);
  return { kept: offerSpaceIds.length > 0 ? "offer" : false, disabledScheduleIds };
}

/** A row in the home is never an offer row: it is the home's own, whatever it was before the move. */
export async function normalizeHomeRow(tx: Tx, packageId: string, homeSpaceId: string) {
  await tx
    .update(spacePackages)
    .set({ placedByOffer: false })
    .where(placementRowJoin(packageId, homeSpaceId));
}

/**
 * Withdraw `packageId` from `spaceIds` of `orgId`. The reach is read under the organization row
 * lock (shared), so a concurrent reach change has committed or waits. Where an offer still
 * reaches a space, its row becomes an offer row (`enabled` and settings kept) and its schedules
 * stay armed; elsewhere {@link withdrawPlacements}.
 *
 * @returns the spaces that lost a placement of their own, those of `spaceIds` an offer still
 *   reaches, and the disabled schedules, whose jobs the caller removes once committed.
 */
export async function withdrawPlacement(
  tx: Tx,
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
): Promise<{ removedSpaceIds: string[]; offerSpaceIds: string[]; disabledScheduleIds: string[] }> {
  if (spaceIds.length === 0) {
    return { removedSpaceIds: [], offerSpaceIds: [], disabledScheduleIds: [] };
  }
  await lockOrganizationRow(tx, orgId, "share");
  const reached = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(inArray(spaces.id, [...spaceIds]), offerReachesSpaceSql(spaces.id, packageId)));
  const reachedIds = reached.map((row) => row.id);
  const kept =
    reachedIds.length === 0
      ? []
      : await tx
          .update(spacePackages)
          .set({ placedByOffer: true, sharedBy: null })
          .where(
            and(
              eq(spacePackages.packageId, packageId),
              inArray(spacePackages.spaceId, reachedIds),
              eq(spacePackages.placedByOffer, false),
            ),
          )
          .returning({ spaceId: spacePackages.spaceId });
  const withdrawn = await withdrawPlacements(
    tx,
    packageId,
    spaceIds.filter((id) => !reachedIds.includes(id)),
  );
  return {
    removedSpaceIds: [...kept.map((row) => row.spaceId), ...withdrawn.removedSpaceIds],
    offerSpaceIds: reachedIds,
    disabledScheduleIds: withdrawn.disabledScheduleIds,
  };
}

/** A `(package, space)` pair of {@link withdrawPlacementPairs}. */
interface PlacementPair {
  packageId: string;
  spaceId: string;
}

/** `(package_id, space_id) IN (…)` over `pairs`, for a table carrying both columns. */
function pairIn(packageId: AnyPgColumn, spaceId: AnyPgColumn, pairs: readonly PlacementPair[]) {
  const values = pairs.map((pair) => sql`(${pair.packageId}, ${pair.spaceId})`);
  return sql`(${packageId}, ${spaceId}) IN (${sql.join(values, sql`, `)})`;
}

/**
 * The one delete of `space_packages` rows: the rows of `packageId` in `spaceIds` go, then its armed
 * schedules there (row lock before schedule lock, as `assertScheduleAgentActive` and the
 * input-settings writers take them); re-placing does not re-arm them. The caller removes their
 * jobs once committed.
 */
export async function withdrawPlacements(
  tx: Tx,
  packageId: string,
  spaceIds: readonly string[],
): Promise<{ removedSpaceIds: string[]; disabledScheduleIds: string[] }> {
  const { removed, disabledScheduleIds } = await withdrawPlacementPairs(
    tx,
    spaceIds.map((spaceId) => ({ packageId, spaceId })),
  );
  return { removedSpaceIds: removed.map((pair) => pair.spaceId), disabledScheduleIds };
}

/** {@link withdrawPlacements} over pairs of several packages, in two statements. */
export async function withdrawPlacementPairs(
  tx: Tx,
  pairs: readonly PlacementPair[],
): Promise<{ removed: PlacementPair[]; disabledScheduleIds: string[] }> {
  if (pairs.length === 0) return { removed: [], disabledScheduleIds: [] };
  const removed = await tx
    .delete(spacePackages)
    .where(pairIn(spacePackages.packageId, spacePackages.spaceId, pairs))
    .returning({ packageId: spacePackages.packageId, spaceId: spacePackages.spaceId });
  const armed = await tx
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(pairIn(schedules.packageId, schedules.spaceId, pairs), eq(schedules.enabled, true)))
    .orderBy(asc(schedules.id))
    .for("update");
  const disabledScheduleIds = armed.map((row) => row.id);
  await disableSchedules(tx, disabledScheduleIds, "package_removed");
  return { removed, disabledScheduleIds };
}
