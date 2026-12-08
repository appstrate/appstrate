// SPDX-License-Identifier: Apache-2.0

/**
 * The access a team-space integration gets from the platform each time it gains a `latest` it did
 * not have (#2586): offered to every personal space when the organization's default member role
 * there may author integrations, so the offer adds no authoring right. Written only where no offer
 * exists: an administrator's offer is never overwritten.
 */

import { and, eq, isNotNull } from "drizzle-orm";
import { orgPackageOffers, organizations, packages, spaces } from "@appstrate/db/schema";
import { packagePermission } from "@appstrate/core/permissions";
import { lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";
import {
  PERSONAL_SPACE_DEFAULT_COLUMNS,
  defaultPersonalSpaceRole,
  personalSpaceDefaultOn,
  personalSpaceDefaultRef,
  psr,
  spacePermissions,
} from "../lib/space-role.ts";
import { listExplicitPlacements } from "./package-org-offers.ts";
import { recordSystemReachChange } from "./audit.ts";
import type { ReachAxes } from "./space-reach.ts";

const DEFAULT_OFFER: ReachAxes = { allPersonalSpaces: true, allTeamSpaces: false };

export interface DefaultAccess {
  orgId: string;
  homeSpaceId: string;
  /** The explicit team-space placements standing beside it. */
  spaceIds: string[];
  entered: string[];
}

/**
 * Writes the default offer of `packageId` when the rule applies, in the transaction giving it a
 * `latest`, locking as the offer writers do (`packages`, then the organization); `null` when none.
 */
export async function applyFirstPublishDefaultAccess(
  tx: Tx,
  packageId: string,
): Promise<DefaultAccess | null> {
  // Type and organization never change: an unlocked read spares every other publish the lock.
  const [pkg] = await tx
    .select({ type: packages.type, orgId: packages.orgId })
    .from(packages)
    .where(eq(packages.id, packageId))
    .limit(1);
  if (!pkg || pkg.type !== "integration" || pkg.orgId === null) return null;
  const { orgId } = pkg;

  const [home] = await tx
    .select({ homeSpaceId: packages.homeSpaceId, source: packages.source })
    .from(packages)
    .where(eq(packages.id, packageId))
    .limit(1)
    // Excludes the doors' FOR SHARE and the writers' FOR UPDATE, not the foreign-key checks.
    .for("no key update", { of: packages });
  if (!home || home.homeSpaceId === null) return null;
  const { homeSpaceId } = home;

  await lockOrganizationRow(tx, orgId);
  // Read after the organization lock: a personal/team conversion flips the kind under that lock.
  const [homeSpace] = await tx
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.id, homeSpaceId))
    .limit(1);
  if (!homeSpace || homeSpace.ownerUserId !== null) return null;

  const [org] = await tx
    .select(PERSONAL_SPACE_DEFAULT_COLUMNS)
    .from(organizations)
    .leftJoin(psr, personalSpaceDefaultOn)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const memberRole = defaultPersonalSpaceRole("member", personalSpaceDefaultRef(org!));
  if (!spacePermissions(memberRole).has(packagePermission(pkg.type, "write"))) return null;

  const [written] = await tx
    .insert(orgPackageOffers)
    .values({ orgId, packageId, offeredBy: null, ...DEFAULT_OFFER })
    .onConflictDoNothing({ target: [orgPackageOffers.orgId, orgPackageOffers.packageId] })
    .returning({ packageId: orgPackageOffers.packageId });
  if (!written) return null;
  const spaceIds = await listExplicitPlacements(tx, orgId, {
    id: packageId,
    source: home.source,
    homeSpaceId,
  });
  // No offer stood before, so the default enters exactly the personal spaces.
  const personal = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), isNotNull(spaces.ownerUserId)));
  return { orgId, homeSpaceId, spaceIds, entered: personal.map((space) => space.id).sort() };
}

/** Audits a written default as `PUT …/access` records an access change, the platform acting; after commit. */
export async function auditFirstPublishDefaultAccess(packageId: string, written: DefaultAccess) {
  await recordSystemReachChange({
    prefix: "package",
    resourceType: "package",
    resourceId: packageId,
    orgId: written.orgId,
    homeSpaceId: written.homeSpaceId,
    before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: written.spaceIds },
    after: { ...DEFAULT_OFFER, spaceIds: written.spaceIds, reason: "first_publish_default" },
    left: [],
    entered: written.entered,
    disabledScheduleIds: [],
  });
}
