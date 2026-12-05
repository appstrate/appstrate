// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own. The offer names those spaces on two
 * axes: the personal spaces (`none`, `admins`: those of the organization's owners and admins,
 * `all`) and every team space or none. A team space can also be chosen one by one, by a placement
 * (`placePackage`), which is no part of the offer. A row always wins, `enabled = false` being the
 * sticky opt-out. Presence of the `org_package_offers` row is the offer.
 *
 * When the reach shrinks (the offer is withdrawn or narrowed, an owner or admin is demoted or
 * leaves, an orphaned personal space becomes a team space), the spaces outside it lose the
 * package: {@link retractOfferFromSpaces}. Reach through the admin role or a space's kind is
 * serialized by the organization row lock, which role writers, exits and the conversion take
 * first; the offer writers and the activation doors take it after the `packages` row, never the
 * reverse.
 *
 * Authority is the route's (`assertPackageOfferAccess`), re-asked here against
 * the home locked by {@link loadPlaceablePackage}, exactly as `placePackage` does.
 */

import { and, eq, inArray, ne, not, notExists, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest } from "../lib/errors.ts";
import { assertHasPublishedVersion, loadPlaceablePackage } from "./space-packages.ts";
import type { ActivationWarning, PlacementAuthority } from "./space-packages.ts";
import { isActiveByDefault, isActiveEverywhereByDefault } from "./package-activation.ts";
import {
  disableArmedSchedules,
  listOrgOffers,
  offerReachesBeyond,
  offerReachesSql,
  withdrawPlacement,
  type OrgOffer,
} from "./package-placement.ts";
import { selectorlessAgentManifest } from "./agent-version-resolver.ts";
import { usedIntegrations } from "./integration-connection-resolver.ts";
import type { PackageType } from "@appstrate/core/validation";
import { lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";

/** The locked package, after the home rule is re-asked against it. */
async function loadOfferablePackage(
  tx: Tx,
  orgId: string,
  packageId: string,
  authorizeHome: PlacementAuthority["authorizeHome"],
) {
  const pkg = await loadPlaceablePackage(tx, { orgId }, packageId, "update");
  if (!authorizeHome(pkg.homeSpaceId)) {
    throw forbidden(
      `Offering '${packageId}' to the organization requires the share permission in its home space — the package moved home while this request was in flight.`,
    );
  }
  return pkg;
}

/**
 * Take the offer away from the spaces matching `lost` (a filter over `spaces`, org boundary
 * included), spaces it no longer reaches. Each loses the package unless it placed it itself: a
 * space holding no row has its armed schedules of the package disabled (`package_removed`), and a
 * row that only decided about the offer is deleted through `withdrawPlacement`. A row only decided
 * about the offer when it is `placed_by_offer`, or when it is a system package's row in a personal
 * space: such a row is never `placed_by_offer` (a system package needs no placement), yet a
 * personal space takes it from an offer alone. The home is left alone: still placed, now merely
 * inactive, its schedules fail visibly like any deactivated package's. Runs after the offer row
 * (or the role that made the space reachable) has changed, in the same transaction.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
 */
async function retractOfferFromSpaces(
  tx: Tx,
  pkg: { id: string; homeSpaceId: string | null },
  lost: SQL | undefined,
): Promise<string[]> {
  const leaving = and(lost, pkg.homeSpaceId === null ? undefined : ne(spaces.id, pkg.homeSpaceId));
  // First the spaces with no row, before the deletes below add to them.
  const disabled = await disableArmedSchedules(
    tx,
    and(
      eq(schedules.packageId, pkg.id),
      inArray(
        schedules.spaceId,
        tx
          .select({ id: spaces.id })
          .from(spaces)
          .where(
            and(
              leaving,
              notExists(
                tx
                  .select({ one: sql`1` })
                  .from(spacePackages)
                  .where(
                    and(eq(spacePackages.packageId, pkg.id), eq(spacePackages.spaceId, spaces.id)),
                  ),
              ),
            ),
          ),
      ),
    ),
  );
  const rows = await tx
    .select({
      spaceId: spacePackages.spaceId,
      placedByOffer: spacePackages.placedByOffer,
      ownerUserId: spaces.ownerUserId,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(and(eq(spacePackages.packageId, pkg.id), leaving));
  for (const row of rows) {
    const standsOnOffer =
      row.placedByOffer || (pkg.homeSpaceId === null && row.ownerUserId !== null);
    if (!standsOnOffer) continue;
    disabled.push(...(await withdrawPlacement(tx, pkg.id, row.spaceId)).disabledScheduleIds);
  }
  return disabled;
}

/** Filter over `spaces`: the spaces of `orgId` `offer` does not reach (all of them without an offer). */
function spacesNotReachedBy(orgId: string, offer: OrgOffer | null) {
  return and(eq(spaces.orgId, orgId), not(offerReachesSql(offer)));
}

function sameOffer(a: OrgOffer, b: OrgOffer): boolean {
  return a.personalSpaces === b.personalSpaces && a.allTeamSpaces === b.allTeamSpaces;
}

/**
 * Offer `packageId` to the organization with the reach `offer`. Idempotent: the same reach
 * leaves the offer as it is; another one rewrites it (`previous` is the offer it replaced, `null`
 * when nothing was replaced), and the
 * spaces the new reach does not take lose the package ({@link retractOfferFromSpaces}); a wider
 * one reaches its new spaces at once, since reach is read, never copied. A package homed in a space needs a
 * published version (`409 package_has_no_version`): outside its home it runs
 * its latest published version. A system package has no home and no such rule.
 *
 * @returns `disabledScheduleIds`: the schedules a narrowing disabled, whose jobs the caller
 *   removes once committed.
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
}> {
  const { orgId, packageId, offeredBy, offer, authorizeHome } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    if (pkg.orgOffer !== null && sameOffer(pkg.orgOffer, offer)) {
      return { created: false, previous: null, disabledScheduleIds: [] };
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
      // The new reach may rest on org roles: read it behind the lock role writers hold.
      await lockOrganizationRow(tx, orgId);
      return {
        created: false,
        previous: pkg.orgOffer,
        // Every space outside the new reach, not only those the old one reached a moment ago:
        // a space that left it earlier without being cleaned is cleaned here.
        disabledScheduleIds: await retractOfferFromSpaces(
          tx,
          pkg,
          spacesNotReachedBy(orgId, offer),
        ),
      };
    }
    if (pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
    const inserted = await tx
      .insert(orgPackageOffers)
      .values({ orgId, packageId, offeredBy, ...offer })
      .onConflictDoNothing()
      .returning({ packageId: orgPackageOffers.packageId });
    return { created: inserted.length > 0, previous: null, disabledScheduleIds: [] };
  });
}

/**
 * The integrations an offered AGENT declares whose own offer does not reach, on either axis, every
 * space the agent's does ({@link offerReachesBeyond}; not offered at all included), and that are
 * not active by default (`[]` for any other `type`). In a personal space the agent reaches and they
 * do not, nobody can switch them on; in such a team space, only a placement can. Offering
 * activates nothing by cascade (credentials stay a per-space decision); it only names them. An
 * integration the organization cannot see is not declared as far as the manifest loader knows, so
 * it is skipped and its existence never leaks.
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
 * Withdraw the offer. Idempotent (`removed: false` when there was none). In the
 * same transaction, every space of the organization loses what stood on the offer
 * ({@link retractOfferFromSpaces}), and none at all when the deployment's
 * default alone still activates it in every space.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
 */
export async function withdrawOrgOffer(params: {
  orgId: string;
  packageId: string;
  authorizeHome: PlacementAuthority["authorizeHome"];
}): Promise<{ removed: boolean; disabledScheduleIds: string[] }> {
  const { orgId, packageId, authorizeHome } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    const removed = await tx
      .delete(orgPackageOffers)
      .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packageId)))
      .returning({ packageId: orgPackageOffers.packageId });
    if (removed.length === 0) return { removed: false, disabledScheduleIds: [] };
    if (isActiveEverywhereByDefault(pkg)) {
      return { removed: true, disabledScheduleIds: [] };
    }
    return {
      removed: true,
      disabledScheduleIds: await retractOfferFromSpaces(tx, pkg, spacesNotReachedBy(orgId, null)),
    };
  });
}

/**
 * An owner or admin of `orgId` stops being one (demoted, or gone from the organization): their
 * personal space leaves the reach of every offer to the admins' personal spaces
 * (`personal_spaces = 'admins'`), and loses those packages
 * ({@link retractOfferFromSpaces}). Runs in the role change's or the exit's transaction, after the
 * membership row is written, under the organization row lock: an activation reached through the
 * admin role re-reads that reach behind the same lock (`loadPlaceablePackage`).
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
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
 * An orphaned personal space became a team space (`convertPersonalSpaceToTeam`): it leaves the
 * reach of every offer that takes no team space (`all_team_spaces = false`), and loses those
 * packages ({@link retractOfferFromSpaces}). Runs in the conversion's transaction, after
 * `owner_user_id` is cleared, under the organization row lock.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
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

/** Every offer of `orgId` matching `offers` leaves the spaces matching `lost`. */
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
