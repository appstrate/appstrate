// SPDX-License-Identifier: Apache-2.0

/**
 * The access a team-space integration gets from the platform when it gains a `latest` (#2586).
 *
 * The gate is the organization's default personal-space role for members: when it lets a member
 * author an integration, offering one to every personal space adds no authoring right, and data
 * access stays governed by connections. Like every offer, it reaches every personal space, guests'
 * included, since reach never reads a role. When the role withholds authoring, the offer stays the
 * administrators' curation decision.
 *
 * The rule is re-evaluated each time the integration gains a `latest` it did not have (its first
 * stable version, or the first after every stable version was deleted) and writes only where no
 * offer exists, so an offer an administrator set is never overwritten.
 */

import { eq } from "drizzle-orm";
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
import type { OrgOffer } from "./package-placement.ts";
import { listExplicitPlacements } from "./package-org-offers.ts";
import { recordSystemReachChange } from "./audit.ts";
import { loadReachSpaces, reachDiff } from "./space-reach.ts";

const DEFAULT_OFFER: OrgOffer = { allPersonalSpaces: true, allTeamSpaces: false };

export interface DefaultAccess {
  orgId: string;
  homeSpaceId: string;
  offer: OrgOffer;
  /** The explicit team-space placements standing beside it, as `PUT …/access` reports them. */
  spaceIds: string[];
  /** The spaces the offer entered: every personal space. */
  entered: string[];
}

/**
 * Writes the default offer of `packageId` when the rule applies and no offer exists. Called in the
 * transaction that gives the package a `latest`, under the version lock, after the artifact upload.
 *
 * Lock order is the offer writers': the `packages` row, then the organization row, and only then is
 * the home's kind read. The row is taken FOR NO KEY UPDATE, which excludes the doors' FOR SHARE and
 * the writers' FOR UPDATE but not the FOR KEY SHARE of foreign-key checks.
 *
 * @returns the offer written, or `null` when none was.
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
  const { entered } = reachDiff(
    { allPersonalSpaces: false, allTeamSpaces: false, spaceIds },
    { ...DEFAULT_OFFER, spaceIds },
    await loadReachSpaces(orgId, tx),
  );
  return { orgId, homeSpaceId, offer: DEFAULT_OFFER, spaceIds, entered };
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
    after: { ...written.offer, spaceIds: written.spaceIds, reason: "first_publish_default" },
    left: [],
    entered: written.entered,
    disabledScheduleIds: [],
  });
}
