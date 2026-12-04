// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own. The offer's `mode` names those
 * spaces: every space of the organization (`on_by_default`), or the personal spaces of its owners
 * and admins (`on_for_admins`). A row always wins, `enabled = false` being the sticky opt-out.
 * Presence of the `org_package_offers` row is the offer.
 *
 * When the reach shrinks (the offer is withdrawn or narrowed, an owner or admin is demoted), the
 * spaces it leaves lose the package: {@link retractOfferFromSpaces}.
 *
 * Authority is the route's (`assertPackageOfferAccess`), re-asked here against
 * the home locked by {@link loadPlaceablePackage}, exactly as `placePackage` does.
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import type { OrgOfferMode } from "@appstrate/db/schema";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest } from "../lib/errors.ts";
import { assertHasPublishedVersion, loadPlaceablePackage } from "./space-packages.ts";
import type { ActivationWarning, PlacementAuthority } from "./space-packages.ts";
import { isActiveByDefault, isActiveEverywhereByDefault } from "./package-activation.ts";
import {
  disableArmedSchedules,
  listOrgOffers,
  spacesReachedBy,
  withdrawPlacement,
} from "./package-placement.ts";
import { selectorlessAgentManifest } from "./agent-version-resolver.ts";
import { usedIntegrations } from "./integration-connection-resolver.ts";
import type { PackageType } from "@appstrate/core/validation";
import type { Tx } from "../lib/db-helpers.ts";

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
 * Take the offer away from `spaceIds`, spaces it reached and no longer does. Each loses the
 * package unless it placed it itself: a row that only decided about the offer is deleted through
 * `withdrawPlacement`, and a space holding no row has its armed schedules of the package disabled
 * (`package_removed`). A row only decided about the offer when it is `placed_by_offer`, or when
 * it is a system package's row in a personal space: such a row is never `placed_by_offer` (a
 * system package needs no placement), yet a personal space takes it from an offer alone. The home is left alone: still placed, now merely
 * inactive, its schedules fail visibly like any deactivated package's. Runs after the offer row
 * (or the role that made the space reachable) has changed, in the same transaction.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
 */
async function retractOfferFromSpaces(
  tx: Tx,
  pkg: { id: string; homeSpaceId: string | null },
  spaceIds: readonly string[],
): Promise<string[]> {
  const lost = spaceIds.filter((spaceId) => spaceId !== pkg.homeSpaceId);
  if (lost.length === 0) return [];
  const rows = await tx
    .select({
      spaceId: spacePackages.spaceId,
      placedByOffer: spacePackages.placedByOffer,
      ownerUserId: spaces.ownerUserId,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(and(eq(spacePackages.packageId, pkg.id), inArray(spacePackages.spaceId, lost)));
  const disabled: string[] = [];
  for (const row of rows) {
    const standsOnOffer =
      row.placedByOffer || (pkg.homeSpaceId === null && row.ownerUserId !== null);
    if (!standsOnOffer) continue;
    disabled.push(...(await withdrawPlacement(tx, pkg.id, row.spaceId)).disabledScheduleIds);
  }
  const withRow = new Set(rows.map((row) => row.spaceId));
  const noRow = lost.filter((spaceId) => !withRow.has(spaceId));
  if (noRow.length > 0) {
    disabled.push(
      ...(await disableArmedSchedules(
        tx,
        and(eq(schedules.packageId, pkg.id), inArray(schedules.spaceId, noRow)),
      )),
    );
  }
  return disabled;
}

/**
 * Offer `packageId` to the organization in `mode`. Idempotent: a repeat in the
 * same mode leaves the offer as it is; a different mode rewrites it (`previousMode` is
 * the mode it had), and the spaces the new mode no longer reaches lose the package
 * ({@link retractOfferFromSpaces}). A package homed in a space needs a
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
  mode: OrgOfferMode;
  authorizeHome: PlacementAuthority["authorizeHome"];
}): Promise<{
  created: boolean;
  previousMode: OrgOfferMode | null;
  disabledScheduleIds: string[];
}> {
  const { orgId, packageId, offeredBy, mode, authorizeHome } = params;
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    if (pkg.orgOffer === mode) {
      return { created: false, previousMode: mode, disabledScheduleIds: [] };
    }
    if (isActiveEverywhereByDefault(pkg)) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: an offer would change nothing.`,
      );
    }
    if (pkg.orgOffer !== null) {
      await tx
        .update(orgPackageOffers)
        .set({ mode })
        .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packageId)));
      const stillReached = new Set(await spacesReachedBy(orgId, mode, tx));
      const left = (await spacesReachedBy(orgId, pkg.orgOffer, tx)).filter(
        (spaceId) => !stillReached.has(spaceId),
      );
      return {
        created: false,
        previousMode: pkg.orgOffer,
        disabledScheduleIds: await retractOfferFromSpaces(tx, pkg, left),
      };
    }
    if (pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
    const inserted = await tx
      .insert(orgPackageOffers)
      .values({ orgId, packageId, offeredBy, mode })
      .onConflictDoNothing()
      .returning({ packageId: orgPackageOffers.packageId });
    return { created: inserted.length > 0, previousMode: null, disabledScheduleIds: [] };
  });
}

/** How far an offer reaches, for comparing two of them: none, the admins' personal spaces, every space. */
function reachRank(mode: OrgOfferMode | null | undefined): number {
  return mode === "on_by_default" ? 2 : mode === "on_for_admins" ? 1 : 0;
}

/**
 * The integrations an offered AGENT declares whose own offer reaches fewer spaces than the
 * agent's: not offered, or offered to the admins while the agent is offered to everyone, and not
 * active by default (`[]` for any other `type`). In the personal spaces the agent reaches and
 * they do not, nobody can switch them on. Offering activates nothing by cascade (credentials stay
 * a per-space decision); it only names them. An integration the organization cannot see is not
 * declared as far as the manifest loader knows, so it is skipped and its existence never leaks.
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
  const agentReach = reachRank(offers.get(packageId));
  return declared
    .filter(
      (req) =>
        reachRank(offers.get(req.integrationId)) < agentReach &&
        !isActiveByDefault({ id: req.integrationId, type: "integration", source: null }),
    )
    .map(({ integrationId, required }) => ({
      field: `integrations.${integrationId}`,
      code: "integration_not_offered",
      title: "Integration Not Offered",
      message: `'${integrationId}' is not offered to every space this agent is offered to: a personal space the agent reaches cannot switch it on; ${
        required
          ? "a launch of this agent there is refused until it is offered."
          : "a run there proceeds without it."
      }`,
      required,
    }));
}

/**
 * Withdraw the offer. Idempotent (`removed: false` when there was none). In the
 * same transaction, every space the offer reached loses the package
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
    const left = await spacesReachedBy(orgId, pkg.orgOffer, tx);
    return { removed: true, disabledScheduleIds: await retractOfferFromSpaces(tx, pkg, left) };
  });
}

/**
 * An owner or admin of `orgId` stops being one: their personal space leaves the reach of every
 * `on_for_admins` offer, and loses those packages ({@link retractOfferFromSpaces}). Runs in the
 * role change's transaction, after the role is written.
 *
 * @returns the disabled schedule ids, whose jobs the caller removes once committed.
 */
export async function retractAdminOffersFromPersonalSpace(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<string[]> {
  const [personal] = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), eq(spaces.ownerUserId, userId)))
    .limit(1);
  if (!personal) return [];
  const offered = await tx
    .select({ id: packages.id, homeSpaceId: packages.homeSpaceId })
    .from(orgPackageOffers)
    .innerJoin(packages, eq(packages.id, orgPackageOffers.packageId))
    .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.mode, "on_for_admins")));
  const disabled: string[] = [];
  for (const pkg of offered) {
    disabled.push(...(await retractOfferFromSpaces(tx, pkg, [personal.id])));
  }
  return disabled;
}
