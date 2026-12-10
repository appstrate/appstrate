// SPDX-License-Identifier: Apache-2.0

/** A package's audience: its placements outside its home (RBAC spec §6.10). */

import { and, eq, ne, or, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { organizationMembers, packages, spacePackages, spaces, user } from "@appstrate/db/schema";
import { forbidden, notFound } from "../lib/errors.ts";
import {
  assertNotCoveredByAxis,
  loadPlaceablePackage,
  placePackage,
  type PlacementAuthority,
} from "./space-packages.ts";
import { withdrawPlacementPairs } from "./package-placement.ts";
import { oneSpaceAccessChange, type OneSpaceAccessChange } from "./package-org-offers.ts";
import type { PlacementRemovalAuthority } from "../lib/package-access.ts";

const sharer = alias(user, "sharer");

/** One entry of `GET /api/packages/{scope}/{name}/shares`. */
interface PackageShareView {
  spaceId: string;
  space_name: string;
  /** `user_id`, not `userId`: one of the enumerated counter-exceptions of CASING_CONVENTIONS. */
  shared_by: { user_id: string; name: string } | null;
  enabled: boolean;
  createdAt: string;
}

/** `null` once the sharer's account is gone or they left the organization (`shared_by` is not cleared). */
export function sharerView(row: {
  sharedBy: string | null;
  sharerName: string | null;
}): PackageShareView["shared_by"] {
  return row.sharedBy && row.sharerName ? { user_id: row.sharedBy, name: row.sharerName } : null;
}

/**
 * Idempotent {@link placePackage} outside the home, refused as it refuses. `enabled` (may the caller
 * activate in the target?) applies to a new row only.
 */
export async function sharePackage(params: {
  packageId: string;
  spaceId: string;
  orgId: string;
  placeAs: PlacementAuthority;
  enabled: boolean;
}): Promise<{ placed: boolean; activated: boolean; access: OneSpaceAccessChange }> {
  const { packageId, spaceId, orgId, placeAs, enabled } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadPlaceablePackage(tx, { orgId, spaceId }, packageId);
    const access = await oneSpaceAccessChange(tx, orgId, pkg, spaceId, "add");
    const row = await placePackage(tx, pkg, spaceId, { ...placeAs, enabled });
    return {
      placed: row !== null,
      activated: row?.enabled ?? false,
      access,
    };
  });
}

/**
 * {@link withdrawPlacementPairs} for one placement outside the home: 404 where none stands (a personal
 * space holds no share), 409 `space_covered_by_axis` as the add. The caller removes the disabled
 * schedules' jobs once committed.
 */
export async function revokePackageShare(params: {
  packageId: string;
  spaceId: string;
  orgId: string;
  /** The route's rule, asked against the locked home. */
  authorityFor: (homeSpaceId: string | null) => PlacementRemovalAuthority | null;
}): Promise<{
  authority: PlacementRemovalAuthority;
  disabledScheduleIds: string[];
  access: OneSpaceAccessChange;
}> {
  const { packageId, spaceId, orgId, authorityFor } = params;
  const notPlaced = () => notFound(`Package '${packageId}' is not placed in that space`);
  return db.transaction(async (tx) => {
    // Judged against the locked home: a re-home since the route's check must not slip through.
    const pkg = await loadPlaceablePackage(tx, { orgId, spaceId }, packageId);
    const authority = authorityFor(pkg.homeSpaceId);
    if (!authority) {
      throw forbidden(
        `Withdrawing a placement of '${packageId}' requires the share permission in its home space — the package moved home while this request was in flight.`,
      );
    }
    if (pkg.homeSpaceId === spaceId || pkg.inPersonalSpace) throw notPlaced();
    assertNotCoveredByAxis(pkg, spaceId);
    const access = await oneSpaceAccessChange(tx, orgId, pkg, spaceId, "remove");
    const { removed, disabledScheduleIds } = await withdrawPlacementPairs(tx, [
      { packageId, spaceId },
    ]);
    // Thrown so the schedules' disable rolls back too.
    if (removed.length === 0) throw notPlaced();
    return { authority, disabledScheduleIds, access };
  });
}

/**
 * The team-space placements outside the home that the caller can name (`nameableSpaceIds`: the
 * spaces `access.space_ids` of the access door lists); `spaceId` narrows to the entry `POST …/shares`
 * answers.
 */
export async function listPackageShares(
  packageId: string,
  orgId: string,
  nameableSpaceIds: ReadonlySet<string>,
  spaceId?: string,
): Promise<PackageShareView[]> {
  const rows = await db
    .select({
      spaceId: spacePackages.spaceId,
      spaceName: spaces.name,
      sharedBy: spacePackages.sharedBy,
      createdAt: spacePackages.installedAt,
      enabled: spacePackages.enabled,
      sharerName: sharer.name,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .innerJoin(packages, eq(packages.id, spacePackages.packageId))
    // Membership is the join so a former member's name is never loaded.
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.userId, spacePackages.sharedBy),
        eq(organizationMembers.orgId, orgId),
      ),
    )
    .leftJoin(sharer, eq(sharer.id, organizationMembers.userId))
    .where(
      and(
        eq(spacePackages.packageId, packageId),
        eq(spacePackages.placedByOffer, false),
        eq(spaces.orgId, orgId),
        isNull(spaces.ownerUserId),
        // A system package is never shared.
        eq(packages.orgId, orgId),
        or(isNull(packages.homeSpaceId), ne(packages.homeSpaceId, spacePackages.spaceId)),
        spaceId ? eq(spacePackages.spaceId, spaceId) : undefined,
      ),
    )
    .orderBy(spacePackages.installedAt);

  return rows
    .filter((row) => nameableSpaceIds.has(row.spaceId))
    .map((row) => ({
      spaceId: row.spaceId,
      space_name: row.spaceName,
      shared_by: sharerView(row),
      enabled: row.enabled,
      createdAt: row.createdAt.toISOString(),
    }));
}
