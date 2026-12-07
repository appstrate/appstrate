// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own; a row always wins.
 *
 * Lock order: `packages` (FOR UPDATE here, FOR SHARE in the doors), the organization row (under
 * which a personal space's reach changes), `space_packages`.
 */

import { and, asc, eq, exists, inArray, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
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
  withdrawPlacement,
  withdrawPlacementPairs,
} from "./package-placement.ts";
import { selectorlessAgentManifest } from "./agent-version-resolver.ts";
import { usedIntegrations } from "./integration-connection-resolver.ts";
import type { PackageType } from "@appstrate/core/validation";
import { lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";
import {
  hasAnyAxis,
  keepUnnameable,
  loadReachSpaces,
  normalizeAccess,
  reachDiff,
  reachesKind,
  sameAccess,
  type ReachAccess,
  type SpaceKind,
} from "./space-reach.ts";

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
 * Retract the packages matching `offered` from the spaces matching `lost` their offer no longer
 * reaches: the rows standing on the offer go, and the armed schedules of the package there are
 * disabled, in a space holding no row too. The home and a row of the space's own are untouched.
 * Under the organization row lock.
 *
 * @returns the packages retracted, and the schedules disabled, whose jobs the caller removes once
 *   committed.
 */
async function retractOffers(
  tx: Tx,
  offered: SQL,
  lost: SQL,
): Promise<{ packageIds: string[]; disabledScheduleIds: string[] }> {
  const armedHere = tx
    .select({ one: sql`1` })
    .from(schedules)
    .where(
      and(
        eq(schedules.packageId, packages.id),
        eq(schedules.spaceId, spaces.id),
        eq(schedules.enabled, true),
      ),
    );
  const leaving = await tx
    .select({ packageId: packages.id, spaceId: spaces.id })
    .from(packages)
    .innerJoin(spaces, lost)
    .leftJoin(
      standingRow,
      and(eq(standingRow.packageId, packages.id), eq(standingRow.spaceId, spaces.id)),
    )
    .where(
      and(
        offered,
        or(isNull(packages.homeSpaceId), ne(spaces.id, packages.homeSpaceId)),
        not(offerReachesSpaceSql(spaces.id, packages.id)),
        or(
          eq(standingRow.placedByOffer, true),
          and(isNull(standingRow.packageId), exists(armedHere)),
        ),
      ),
    );
  const { disabledScheduleIds } = await withdrawPlacementPairs(tx, leaving);
  const packageIds = [...new Set(leaving.map((pair) => pair.packageId))].sort();
  return { packageIds, disabledScheduleIds };
}

/**
 * The team spaces outside the home holding a placement of their own (a row not placed by the offer):
 * the spaces `PUT …/access` names in `space_ids`. {@link isExplicitPlacement} is the same rule for
 * one row in memory.
 */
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

/** {@link listExplicitPlacements}'s rule for one row of the organization; `kind` is its space's. */
export function isExplicitPlacement(
  pkg: { source: string | null; homeSpaceId: string | null },
  row: { spaceId: string; placedByOffer: boolean; kind: SpaceKind },
): boolean {
  return (
    pkg.source !== "system" &&
    !row.placedByOffer &&
    row.kind === "team" &&
    row.spaceId !== pkg.homeSpaceId
  );
}

/**
 * The one write of a package's access: the offer's axes AND the explicit placements outside the
 * home become `next`, in one transaction. Idempotent: an identical `next` writes nothing. With the
 * team axis on, no team space is chosen: turning it on makes every explicit placement outside the
 * home an offer row (`enabled`, settings and schedules kept), those the caller cannot see included.
 *
 * Authority: changing an axis needs `offerAuthorizeHome` (an organization owner or admin, plus the
 * share permission in the home; `null` when the caller is not one); changing `spaceIds` needs
 * `placeAs` (the share permission in the home). A part that does not change needs nothing.
 *
 * @param destinations the spaces the caller can see, with whether the caller may activate there (a
 *   new placement lands ON there, and where the team axis being turned off ran it without a row); a
 *   chosen space absent from it is a 404, whatever is stored there.
 *   With the team axis off, a placement of a space the caller cannot see is outside what the body
 *   can say: it is kept, and never listed.
 * @returns what stood before and what stands now (as the caller sees them), the spaces the package
 *   left and entered, the added spaces where it landed ON and the caller may activate, and the
 *   schedules disabled, whose jobs the caller removes once committed.
 * @throws 403 without the authority; 400 when an axis is set on a package already active by the
 *   deployment's default, or a system package is given `space_ids`; 404 for a space outside
 *   `destinations`; 409 `package_has_no_version` when the offer reaches a new kind of space; the
 *   refusals of {@link placePackage}.
 */
export async function setPackageAccess(params: {
  orgId: string;
  packageId: string;
  actor: string;
  next: ReachAccess;
  offerAuthorizeHome: PlacementAuthority["authorizeHome"] | null;
  placeAs: PlacementAuthority;
  destinations: ReadonlyMap<string, { enabled: boolean }>;
}): Promise<{
  before: ReachAccess;
  after: ReachAccess;
  changed: boolean;
  homeSpaceId: string | null;
  left: string[];
  entered: string[];
  activatedSpaceIds: string[];
  disabledScheduleIds: string[];
}> {
  const { orgId, packageId, actor, offerAuthorizeHome, placeAs, destinations } = params;
  const requested = normalizeAccess(params.next);
  return db.transaction(async (tx) => {
    const pkg = await loadOfferablePackage(
      tx,
      orgId,
      packageId,
      offerAuthorizeHome ?? placeAs.authorizeHome,
    );
    if (pkg.source === "system" && requested.spaceIds.length > 0) {
      throw invalidRequest(
        `'${packageId}' ships with the deployment and is placed in every space: only the offer's axes apply to it, so space_ids must be empty.`,
        "space_ids",
      );
    }
    const unseen = requested.spaceIds.find((id) => !destinations.has(id));
    if (unseen) throw notFound(`Space '${unseen}' not found`);
    const previous = pkg.orgOffer;
    const explicit = await listExplicitPlacements(tx, orgId, pkg);
    const canName = (id: string) => destinations.has(id);
    const before: ReachAccess = {
      allPersonalSpaces: previous?.allPersonalSpaces ?? false,
      allTeamSpaces: previous?.allTeamSpaces ?? false,
      spaceIds: explicit.filter(canName),
    };
    const next = keepUnnameable(explicit, requested, canName);
    const after: ReachAccess = { ...next, spaceIds: next.spaceIds.filter(canName) };
    const unchanged = {
      before,
      after: before,
      changed: false,
      homeSpaceId: pkg.homeSpaceId,
      left: [],
      entered: [],
      activatedSpaceIds: [],
      disabledScheduleIds: [],
    };
    if (sameAccess(before, after)) return unchanged;
    const nextOffer = hasAnyAxis(next)
      ? { allPersonalSpaces: next.allPersonalSpaces, allTeamSpaces: next.allTeamSpaces }
      : null;
    const axesChanged =
      before.allPersonalSpaces !== next.allPersonalSpaces ||
      before.allTeamSpaces !== next.allTeamSpaces;
    const added = next.spaceIds.filter((id) => !explicit.includes(id));
    const removed = explicit.filter((id) => !next.spaceIds.includes(id));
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
    // A homed package runs its latest version wherever it is placed: the reach widens only onto one.
    if (pkg.homeSpaceId !== null && offerReachesBeyond(nextOffer, previous)) {
      await assertHasPublishedVersion(pkg.id, tx);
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
        await tx
          .insert(orgPackageOffers)
          .values({ orgId, packageId, offeredBy: actor, ...nextOffer });
      } else await tx.update(orgPackageOffers).set(nextOffer).where(thisOffer);
    }
    // An added space is a team space (a personal one is refused), placed after the offer is
    // rewritten: one the team axis reached ran the package without a row, and keeps running it.
    const wasReached = previous !== null && reachesKind(previous, "team");
    const activatedSpaceIds: string[] = [];
    for (const spaceId of added) {
      const mayActivate = destinations.get(spaceId)!.enabled;
      const target = await loadPlaceablePackage(tx, { orgId, spaceId }, packageId);
      const row = await placePackage(tx, target, spaceId, {
        ...placeAs,
        enabled: mayActivate || wasReached,
      });
      if (mayActivate && row?.enabled) activatedSpaceIds.push(spaceId);
    }
    // A removed space the new offer reaches keeps its row as an offer row (enabled state, settings
    // and schedules kept): with the team axis on, that is every explicit placement.
    const { disabledScheduleIds } = await withdrawPlacement(tx, orgId, packageId, removed);
    if (axesChanged && offerReachesBeyond(previous, nextOffer)) {
      const retracted = await retractOffers(
        tx,
        eq(packages.id, packageId),
        eq(spaces.orgId, orgId),
      );
      disabledScheduleIds.push(...retracted.disabledScheduleIds);
    }
    const { left, entered } = reachDiff(
      { ...before, spaceIds: explicit },
      next,
      (await loadReachSpaces(orgId, tx)).filter((space) => space.id !== pkg.homeSpaceId),
    );
    return {
      before,
      after,
      changed: true,
      homeSpaceId: pkg.homeSpaceId,
      left,
      entered,
      activatedSpaceIds,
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
 * Retract every offer of `orgId` from the spaces matching `spaceFilter` it no longer reaches (a
 * personal space turned team space), and make the system packages' rows left there the space's
 * own: a team space writes them so (`offerOnlyRow`), a system package being placed in every team
 * space without an offer. Under the organization row lock.
 */
export async function retractOffersFromSpaces(
  tx: Tx,
  orgId: string,
  spaceFilter: SQL,
): Promise<{ packageIds: string[]; disabledScheduleIds: string[] }> {
  const offeredHere = tx
    .select({ one: sql`1` })
    .from(orgPackageOffers)
    .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packages.id)));
  const inFilter = and(eq(spaces.orgId, orgId), spaceFilter)!;
  const retracted = await retractOffers(tx, exists(offeredHere), inFilter);
  const teamSpaces = tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(inFilter, isNull(spaces.ownerUserId)));
  const systemPackages = tx
    .select({ id: packages.id })
    .from(packages)
    .where(eq(packages.source, "system"));
  await tx
    .update(spacePackages)
    .set({ placedByOffer: false })
    .where(
      and(
        eq(spacePackages.placedByOffer, true),
        inArray(spacePackages.spaceId, teamSpaces),
        inArray(spacePackages.packageId, systemPackages),
      ),
    );
  return retracted;
}
