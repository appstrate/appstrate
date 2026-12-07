// SPDX-License-Identifier: Apache-2.0

/**
 * The access a team-space package gets from the platform at its first published version (#2586).
 *
 * Offering an integration to every personal space grants nothing a member could not do already:
 * they could author the same integration in their own space, and data access stays governed by
 * the connections. So it is offered there by default, unless the organization's personal-space
 * role withholds authoring — the offer then stays the organization's curation gate.
 */

import { eq } from "drizzle-orm";
import { orgPackageOffers, organizations, packages, spaces } from "@appstrate/db/schema";
import { packagePermission } from "@appstrate/core/permissions";
import type { PackageType } from "@appstrate/core/validation";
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
import { recordAudit } from "./audit.ts";

export const PERSONAL_OFFER_BY_DEFAULT: ReadonlySet<PackageType> = new Set(["integration"]);

const DEFAULT_OFFER: OrgOffer = { allPersonalSpaces: true, allTeamSpaces: false };

export interface DefaultAccess {
  orgId: string;
  homeSpaceId: string;
  offer: OrgOffer;
}

/**
 * Writes the default offer of `packageId` when the rule applies and no offer exists. Called in the
 * transaction that gives the package its first `latest`, under the version lock.
 *
 * Lock order, as the offer writers: `packages` FOR UPDATE, then the organization row.
 *
 * @returns the offer written, or `null` when none was.
 */
export async function applyFirstPublishDefaultAccess(
  tx: Tx,
  packageId: string,
): Promise<DefaultAccess | null> {
  const [pkg] = await tx
    .select({
      type: packages.type,
      orgId: packages.orgId,
      homeSpaceId: packages.homeSpaceId,
      personalHome: spaces.ownerUserId,
    })
    .from(packages)
    .leftJoin(spaces, eq(spaces.id, packages.homeSpaceId))
    .where(eq(packages.id, packageId))
    .limit(1)
    .for("update", { of: packages });
  if (!pkg || !PERSONAL_OFFER_BY_DEFAULT.has(pkg.type)) return null;
  const { orgId, homeSpaceId } = pkg;
  if (orgId === null || homeSpaceId === null || pkg.personalHome !== null) return null;

  await lockOrganizationRow(tx, orgId);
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
  return written ? { orgId, homeSpaceId, offer: DEFAULT_OFFER } : null;
}

/** Audits a written default as `PUT …/access` records an access change; after commit. */
export async function auditFirstPublishDefaultAccess(packageId: string, written: DefaultAccess) {
  await recordAudit({
    orgId: written.orgId,
    spaceId: written.homeSpaceId,
    actorType: "system",
    action: "package.access_changed",
    resourceType: "package",
    resourceId: packageId,
    before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
    // No explicit placement can precede the first version (`package_has_no_version`).
    after: { ...written.offer, spaceIds: [], reason: "first_publish_default" },
  });
}
