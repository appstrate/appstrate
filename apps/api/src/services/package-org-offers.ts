// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own; a row always wins.
 *
 * Lock order: `packages` (FOR UPDATE here, FOR SHARE in the doors), the organization row (under
 * which a personal space's reach changes), `space_packages`.
 */

import { and, asc, eq, inArray, isNull, ne, not, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import {
  assertHasPublishedVersion,
  loadPlaceablePackage,
  lockPlaceablePackage,
  placePackage,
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
  const leaving = await tx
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
  const spaceIds = leaving.map((row) => row.id);
  return (await withdrawPlacements(tx, pkg.id, spaceIds)).disabledScheduleIds;
}

/** The complete access of a package: the offer's two axes and the team spaces chosen one by one. */
export interface PackageAccess {
  allPersonalSpaces: boolean;
  allTeamSpaces: boolean;
  /** Sorted, unique, never the home. */
  spaceIds: string[];
}

/** `ReachAccess` on the wire. */
export function packageAccessWire(access: PackageAccess) {
  return {
    all_personal_spaces: access.allPersonalSpaces,
    all_team_spaces: access.allTeamSpaces,
    space_ids: access.spaceIds,
  };
}

/** The offer row an access stands for: none when neither axis is on. */
function offerOf(
  access: Pick<PackageAccess, "allPersonalSpaces" | "allTeamSpaces">,
): OrgOffer | null {
  return access.allPersonalSpaces || access.allTeamSpaces
    ? { allPersonalSpaces: access.allPersonalSpaces, allTeamSpaces: access.allTeamSpaces }
    : null;
}

/** The team spaces outside the home holding a placement of their own (a row not placed by the offer). */
export async function listExplicitPlacements(
  tx: Tx,
  orgId: string,
  pkg: { id: string; source: string | null; homeSpaceId: string | null },
): Promise<string[]> {
  // A system package's rows are the deployment's, never an audience.
  if (pkg.source === "system") return [];
  const rows = await tx
    .select({ id: spacePackages.spaceId })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(
      and(
        eq(spacePackages.packageId, pkg.id),
        eq(spacePackages.placedByOffer, false),
        eq(spaces.orgId, orgId),
        isNull(spaces.ownerUserId),
        pkg.homeSpaceId === null ? undefined : ne(spacePackages.spaceId, pkg.homeSpaceId),
      ),
    )
    .orderBy(asc(spacePackages.spaceId));
  return rows.map((row) => row.id);
}

/**
 * The one write of a package's access: the offer's axes AND the explicit placements outside the
 * home become `next`, in one transaction. Idempotent: an identical `next` writes nothing.
 *
 * Authority: changing an axis needs `offerAuthorizeHome` (an organization owner or admin, plus the
 * share permission in the home; `null` when the caller is not one); changing `spaceIds` needs
 * `placeAs` (the share permission in the home). A part that does not change needs nothing.
 *
 * @param destinations the spaces the caller can see, with whether a new placement lands on (the
 *   caller may activate there); an added space absent from it is a 404. A placement of a space the
 *   caller cannot see is outside what the body can say: it is kept, and never listed.
 * @returns what stood before and what stands now, and the schedules disabled, whose jobs the
 *   caller removes once committed.
 * @throws 403 without the authority; 400 when an axis is set on a package already active by the
 *   deployment's default; 404 for an unreachable added space; the refusals of
 *   {@link placePackage}.
 */
export async function setPackageAccess(params: {
  orgId: string;
  packageId: string;
  actor: string;
  next: PackageAccess;
  offerAuthorizeHome: PlacementAuthority["authorizeHome"] | null;
  placeAs: PlacementAuthority;
  destinations: ReadonlyMap<string, { enabled: boolean }>;
}): Promise<{
  before: PackageAccess;
  after: PackageAccess;
  changed: boolean;
  disabledScheduleIds: string[];
}> {
  const { orgId, packageId, actor, offerAuthorizeHome, placeAs, destinations } = params;
  const spaceIds = [...new Set(params.next.spaceIds)].sort();
  const next: PackageAccess = { ...params.next, spaceIds };
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(
      tx,
      orgId,
      packageId,
      offerAuthorizeHome ?? placeAs.authorizeHome,
    );
    const previous = pkg.orgOffer;
    const explicit = await listExplicitPlacements(tx, orgId, pkg);
    const visibleExplicit = explicit.filter((id) => destinations.has(id));
    const before: PackageAccess = {
      allPersonalSpaces: previous?.allPersonalSpaces ?? false,
      allTeamSpaces: previous?.allTeamSpaces ?? false,
      spaceIds: visibleExplicit,
    };
    const nextOffer = offerOf(next);
    const axesChanged =
      before.allPersonalSpaces !== next.allPersonalSpaces ||
      before.allTeamSpaces !== next.allTeamSpaces;
    const added = spaceIds.filter((id) => !explicit.includes(id));
    const removed = visibleExplicit.filter((id) => !spaceIds.includes(id));
    if (!axesChanged && added.length === 0 && removed.length === 0) {
      return { before, after: before, changed: false, disabledScheduleIds: [] };
    }
    if (axesChanged && !offerAuthorizeHome) {
      throw forbidden(
        `Changing which spaces the organization offers '${packageId}' to requires an owner or admin user credential, unconfined to spaces.`,
      );
    }
    if (added.length + removed.length > 0 && !placeAs.authorizeHome(pkg.homeSpaceId)) {
      throw forbidden(
        `Choosing the spaces of '${packageId}' requires the share permission in its home space — the package moved home while this request was in flight.`,
      );
    }
    if (axesChanged && nextOffer !== null && isActiveEverywhereByDefault(pkg)) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: an offer would change nothing.`,
      );
    }
    // A reach change serializes with the doors, which read the reach under this row.
    await lockOrganizationRow(tx, orgId);
    if (axesChanged) {
      const thisOffer = and(
        eq(orgPackageOffers.orgId, orgId),
        eq(orgPackageOffers.packageId, packageId),
      );
      if (nextOffer === null) await tx.delete(orgPackageOffers).where(thisOffer);
      else if (previous === null) {
        if (pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
        await tx
          .insert(orgPackageOffers)
          .values({ orgId, packageId, offeredBy: actor, ...nextOffer });
      } else await tx.update(orgPackageOffers).set(nextOffer).where(thisOffer);
    }
    for (const spaceId of added) {
      const destination = destinations.get(spaceId);
      if (!destination) throw notFound(`Space '${spaceId}' not found`);
      const target = await loadPlaceablePackage(tx, { orgId, spaceId }, packageId);
      await placePackage(tx, target, spaceId, { ...placeAs, enabled: destination.enabled });
    }
    // A removed space the new team axis still covers is no longer chosen but still reached: its row
    // becomes an offer row, enabled state, settings and schedules kept. The others lose it.
    const covered = next.allTeamSpaces ? removed : [];
    if (covered.length > 0) {
      await tx
        .update(spacePackages)
        .set({ placedByOffer: true, sharedBy: null })
        .where(
          and(eq(spacePackages.packageId, packageId), inArray(spacePackages.spaceId, covered)),
        );
    }
    const disabledScheduleIds = (
      await withdrawPlacements(
        tx,
        packageId,
        removed.filter((id) => !covered.includes(id)),
      )
    ).disabledScheduleIds;
    if (
      axesChanged &&
      !isActiveEverywhereByDefault(pkg) &&
      offerReachesBeyond(previous, nextOffer)
    ) {
      disabledScheduleIds.push(...(await retractOfferFromSpaces(tx, pkg, eq(spaces.orgId, orgId))));
    }
    return {
      before,
      after: { ...next, spaceIds: spaceIds.filter((id) => destinations.has(id)) },
      changed: true,
      disabledScheduleIds,
    };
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
 * Retract every offer of `orgId` from the spaces matching `spaceFilter` it no longer reaches
 * (a personal space turned team space). Under the
 * organization row lock.
 */
export async function retractOffersFromSpaces(
  tx: Tx,
  orgId: string,
  spaceFilter: SQL,
): Promise<string[]> {
  const offered = await tx
    .select({ id: packages.id, homeSpaceId: packages.homeSpaceId })
    .from(orgPackageOffers)
    .innerJoin(packages, eq(packages.id, orgPackageOffers.packageId))
    .where(eq(orgPackageOffers.orgId, orgId));
  const disabled: string[] = [];
  for (const pkg of offered) {
    disabled.push(
      ...(await retractOfferFromSpaces(tx, pkg, and(eq(spaces.orgId, orgId), spaceFilter))),
    );
  }
  return disabled;
}
