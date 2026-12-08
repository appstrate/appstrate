// SPDX-License-Identifier: Apache-2.0

/** PLACEMENT (RBAC spec §6.9, §6.10): homed here, a row here, the deployment's, or an offer's. */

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

/** Does an offer of `packageId` (default: the outer row) reach `spaceId`? A correlated EXISTS. */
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
 * Is the package placed in `spaceId`? Needs a LEFT JOIN of `spacePackages` on
 * {@link placementRowJoin}; org and shadow filters are the caller's.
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
 * The ON clause of every placement-aware join: `(this package, THIS space)`; without the space it
 * means "placed anywhere" (`package-placement-parity.test.ts`). `spaceId` may be a column.
 */
export function placementRowJoin(packageId: string | AnyPgColumn, spaceId: string | AnyPgColumn) {
  return and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, spaceId));
}

/** Placed in a space other than `exceptSpaceId`, or offered? Then the sweeper re-homes it. */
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
 * What a home move (`PUT …/home`) does to the home it leaves, in the caller's transaction.
 * @returns `kept`: `true` when that space keeps a row of its own (`keep`, a team space the offer
 *   does not reach), `"offer"` when an offer reaches it, else `false`; and the disabled schedules.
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

/** A row in the home is the home's own, never an offer row, whatever it was before the move. */
export async function normalizeHomeRow(tx: Tx, packageId: string, homeSpaceId: string) {
  await tx
    .update(spacePackages)
    .set({ placedByOffer: false })
    .where(placementRowJoin(packageId, homeSpaceId));
}

/**
 * Withdraw `packageId` from `spaceIds`, the reach read under the organization row lock (shared):
 * where an offer still reaches a space its row becomes an offer row (state kept, schedules armed),
 * elsewhere {@link withdrawPlacementPairs}. Returns the spaces still reached, disabled schedules.
 */
export async function withdrawPlacement(
  tx: Tx,
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
): Promise<{ offerSpaceIds: string[]; disabledScheduleIds: string[] }> {
  if (spaceIds.length === 0) return { offerSpaceIds: [], disabledScheduleIds: [] };
  await lockOrganizationRow(tx, orgId, "share");
  const reached = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(inArray(spaces.id, [...spaceIds]), offerReachesSpaceSql(spaces.id, packageId)));
  const offerSpaceIds = reached.map((row) => row.id);
  if (offerSpaceIds.length > 0) {
    await tx
      .update(spacePackages)
      .set({ placedByOffer: true, sharedBy: null })
      .where(
        and(
          eq(spacePackages.packageId, packageId),
          inArray(spacePackages.spaceId, offerSpaceIds),
          eq(spacePackages.placedByOffer, false),
        ),
      );
  }
  const { disabledScheduleIds } = await withdrawPlacementPairs(
    tx,
    spaceIds.filter((id) => !offerSpaceIds.includes(id)).map((spaceId) => ({ packageId, spaceId })),
  );
  return { offerSpaceIds, disabledScheduleIds };
}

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
 * The one delete of `space_packages` rows: the pairs' rows go, then their armed schedules (row lock
 * before schedule lock, as `assertScheduleAgentActive` and the input-settings writers take them);
 * re-placing does not re-arm them. The caller removes their jobs once committed.
 */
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
