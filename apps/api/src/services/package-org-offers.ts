// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own; a row always wins.
 *
 * Lock order: `packages` (FOR UPDATE here, FOR SHARE in the doors), the organization row (under
 * which a personal space's reach changes), `space_packages`.
 */

import { and, eq, isNull, ne, not, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest } from "../lib/errors.ts";
import {
  assertHasPublishedVersion,
  lockPlaceablePackage,
  upsertPlacements,
} from "./space-packages.ts";
import type { ActivationWarning, PlacementAuthority } from "./space-packages.ts";
import { isActiveByDefault, isActiveEverywhereByDefault } from "./package-activation.ts";
import {
  listOrgOffers,
  offerReachesBeyond,
  offerReachesSpaceSql,
  withdrawPlacements,
  type OrgOffer,
} from "./package-placement.ts";
import { selectorlessAgentManifest } from "./agent-version-resolver.ts";
import { usedIntegrations } from "./integration-connection-resolver.ts";
import type { PackageType } from "@appstrate/core/validation";
import { lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";

async function loadOfferablePackage(
  tx: Tx,
  orgId: string,
  packageId: string,
  authorizeHome: PlacementAuthority["authorizeHome"],
) {
  const pkg = await lockPlaceablePackage(tx, orgId, packageId, "update");
  if (!authorizeHome(pkg.homeSpaceId)) {
    throw forbidden(
      `Offering '${packageId}' to the organization requires the share permission in its home space — the package moved home while this request was in flight.`,
    );
  }
  const orgOffer = (await listOrgOffers(orgId, [packageId], tx)).get(packageId) ?? null;
  return { ...pkg, orgOffer };
}

const standingRow = alias(spacePackages, "standing_row");

/**
 * The spaces matching `lost` the offer no longer reaches lose it, unless a real placement stands.
 */
async function retractOfferFromSpaces(
  tx: Tx,
  pkg: { id: string; homeSpaceId: string | null },
  lost: SQL | undefined,
): Promise<string[]> {
  const leaving = tx
    .select({ id: spaces.id })
    .from(spaces)
    .leftJoin(
      standingRow,
      and(eq(standingRow.packageId, pkg.id), eq(standingRow.spaceId, spaces.id)),
    )
    .where(
      and(
        lost,
        pkg.homeSpaceId === null ? undefined : ne(spaces.id, pkg.homeSpaceId),
        not(offerReachesSpaceSql(spaces.id, pkg.id)),
        or(isNull(standingRow.packageId), eq(standingRow.placedByOffer, true)),
      ),
    );
  return (await withdrawPlacements(tx, pkg.id, leaving)).disabledScheduleIds;
}

/**
 * Leaving the team axis keeps every team space as a placement of its own, as a connection's shares
 * outlive `all_team_spaces`. Returns the spaces whose row it inserted or converted.
 */
async function keepTeamSpaces(
  tx: Tx,
  orgId: string,
  pkg: { id: string; homeSpaceId: string | null },
  actor: string,
): Promise<string[]> {
  const teamSpaces = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.orgId, orgId),
        isNull(spaces.ownerUserId),
        pkg.homeSpaceId === null ? undefined : ne(spaces.id, pkg.homeSpaceId),
      ),
    );
  const kept = await upsertPlacements(
    tx,
    pkg.id,
    teamSpaces.map((space) => space.id),
    { sharedBy: actor, enabled: true },
  );
  return kept.map((row) => row.spaceId);
}

const NO_RETRACTION = { disabledScheduleIds: [], keptSpaceIds: [] };

/**
 * The tail of every reach change: under the organization row lock, keep the team spaces when the
 * team axis is left (`leavesTeamAxis`), then retract the offer from the spaces it no longer
 * reaches.
 */
async function changeReach(
  tx: Tx,
  orgId: string,
  pkg: { id: string; homeSpaceId: string | null },
  actor: string,
  leavesTeamAxis: boolean,
): Promise<{ disabledScheduleIds: string[]; keptSpaceIds: string[] }> {
  await lockOrganizationRow(tx, orgId);
  const keptSpaceIds = leavesTeamAxis ? await keepTeamSpaces(tx, orgId, pkg, actor) : [];
  return {
    disabledScheduleIds: await retractOfferFromSpaces(tx, pkg, eq(spaces.orgId, orgId)),
    keptSpaceIds,
  };
}

/**
 * Offer `packageId` with the reach `offer`, idempotently. A narrower reach retracts, except on the
 * team axis.
 */
export async function offerPackageToOrg(params: {
  orgId: string;
  packageId: string;
  offeredBy: string;
  offer: OrgOffer;
  authorizeHome: PlacementAuthority["authorizeHome"];
}): Promise<{
  created: boolean;
  previous: OrgOffer | null;
  disabledScheduleIds: string[];
  keptSpaceIds: string[];
}> {
  const { orgId, packageId, offeredBy, offer, authorizeHome } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    if (
      pkg.orgOffer !== null &&
      pkg.orgOffer.personalSpaces === offer.personalSpaces &&
      pkg.orgOffer.allTeamSpaces === offer.allTeamSpaces
    ) {
      return { created: false, previous: null, ...NO_RETRACTION };
    }
    if (isActiveEverywhereByDefault(pkg)) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: an offer would change nothing.`,
      );
    }
    if (pkg.orgOffer !== null) {
      await tx
        .update(orgPackageOffers)
        .set(offer)
        .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packageId)));
      return {
        created: false,
        previous: pkg.orgOffer,
        ...(await changeReach(
          tx,
          orgId,
          pkg,
          offeredBy,
          pkg.orgOffer.allTeamSpaces && !offer.allTeamSpaces,
        )),
      };
    }
    if (pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
    const inserted = await tx
      .insert(orgPackageOffers)
      .values({ orgId, packageId, offeredBy, ...offer })
      .onConflictDoNothing()
      .returning({ packageId: orgPackageOffers.packageId });
    return { created: inserted.length > 0, previous: null, ...NO_RETRACTION };
  });
}

/**
 * The integrations an offered AGENT declares that would not run everywhere it does
 * ({@link offerReachesBeyond}). Offering activates nothing by cascade; an integration the
 * organization cannot see is skipped, so its existence never leaks.
 */
export async function offerClosureWarnings(
  orgId: string,
  packageId: string,
  type: PackageType,
): Promise<ActivationWarning[]> {
  if (type !== "agent") return [];
  const manifest = await selectorlessAgentManifest(packageId);
  if (!manifest) return [];
  const declared = (await usedIntegrations([manifest], orgId))[0]!;
  const offers = await listOrgOffers(orgId, [
    packageId,
    ...declared.map((req) => req.integrationId),
  ]);
  const agentOffer = offers.get(packageId) ?? null;
  return declared
    .filter(
      (req) =>
        offerReachesBeyond(agentOffer, offers.get(req.integrationId) ?? null) &&
        !isActiveByDefault({ id: req.integrationId, type: "integration", source: null }),
    )
    .map(({ integrationId, required }) => ({
      field: `integrations.${integrationId}`,
      code: "integration_not_offered",
      title: "Integration Not Offered",
      message: `'${integrationId}' is not offered to every space this agent is offered to: a personal space the agent reaches cannot switch it on, a team space only once it is placed there; ${
        required
          ? "a launch of this agent where it is not active is refused."
          : "a run where it is not active proceeds without it."
      }`,
      required,
    }));
}

/**
 * Withdraw the offer, idempotently. The team spaces are kept, the rest lose what stood on the
 * offer.
 * The caller removes the disabled schedules' jobs once committed.
 */
export async function withdrawOrgOffer(params: {
  orgId: string;
  packageId: string;
  withdrawnBy: string;
  authorizeHome: PlacementAuthority["authorizeHome"];
}): Promise<{ removed: boolean; disabledScheduleIds: string[]; keptSpaceIds: string[] }> {
  const { orgId, packageId, withdrawnBy, authorizeHome } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    const removed = await tx
      .delete(orgPackageOffers)
      .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packageId)))
      .returning({ packageId: orgPackageOffers.packageId });
    if (removed.length === 0) return { removed: false, ...NO_RETRACTION };
    if (isActiveEverywhereByDefault(pkg)) return { removed: true, ...NO_RETRACTION };
    return {
      removed: true,
      ...(await changeReach(tx, orgId, pkg, withdrawnBy, pkg.orgOffer?.allTeamSpaces === true)),
    };
  });
}

/**
 * A demoted or departed admin's personal space leaves the `admins` offers. Under the organization
 * row lock.
 */
export async function retractAdminOffersFromPersonalSpace(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<string[]> {
  return retractOffersFromSpaces(
    tx,
    orgId,
    eq(orgPackageOffers.personalSpaces, "admins"),
    and(eq(spaces.orgId, orgId), eq(spaces.ownerUserId, userId)),
  );
}

/**
 * A personal space turned team space leaves the offers that take no team space. Under the
 * organization row lock.
 */
export async function retractPersonalOffersFromConvertedSpace(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<string[]> {
  return retractOffersFromSpaces(
    tx,
    orgId,
    eq(orgPackageOffers.allTeamSpaces, false),
    and(eq(spaces.orgId, orgId), eq(spaces.id, spaceId)),
  );
}

async function retractOffersFromSpaces(
  tx: Tx,
  orgId: string,
  offers: SQL,
  lost: SQL | undefined,
): Promise<string[]> {
  const offered = await tx
    .select({ id: packages.id, homeSpaceId: packages.homeSpaceId })
    .from(orgPackageOffers)
    .innerJoin(packages, eq(packages.id, orgPackageOffers.packageId))
    .where(and(eq(orgPackageOffers.orgId, orgId), offers));
  const disabled: string[] = [];
  for (const pkg of offered) {
    disabled.push(...(await retractOfferFromSpaces(tx, pkg, lost)));
  }
  return disabled;
}
