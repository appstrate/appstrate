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

type Retraction = { disabledScheduleIds: string[]; keptSpaceIds: string[] };

function noRetraction(): Retraction {
  return { disabledScheduleIds: [], keptSpaceIds: [] };
}

/**
 * The tail of a reach change that narrows: under the organization row lock, keep the team spaces
 * when the team axis is left (`leavesTeamAxis`), then retract the offer from the spaces it no
 * longer reaches.
 */
async function changeReach(
  tx: Tx,
  orgId: string,
  pkg: { id: string; homeSpaceId: string | null },
  actor: string,
  { leavesTeamAxis }: { leavesTeamAxis: boolean },
): Promise<Retraction> {
  const keptSpaceIds = leavesTeamAxis ? await keepTeamSpaces(tx, orgId, pkg, actor) : [];
  return {
    disabledScheduleIds: await retractOfferFromSpaces(tx, pkg, eq(spaces.orgId, orgId)),
    keptSpaceIds,
  };
}

type OfferWrite = Retraction & {
  outcome: "created" | "changed" | "unchanged" | "removed";
  /** The offer before this write: set for `changed` and `removed`. */
  previous: OrgOffer | null;
};

/**
 * The one offer write: set the reach to `next`, or withdraw the offer (`null`), idempotently. A
 * change takes the organization row lock; the retraction runs only when the reach narrows.
 */
async function setOrgOffer(
  params: {
    orgId: string;
    packageId: string;
    actor: string;
    authorizeHome: PlacementAuthority["authorizeHome"];
  },
  next: OrgOffer | null,
): Promise<OfferWrite> {
  const { orgId, packageId, actor, authorizeHome } = params;
  return db.transaction(async (tx): Promise<OfferWrite> => {
    const pkg = await loadOfferablePackage(tx, orgId, packageId, authorizeHome);
    const previous = pkg.orgOffer;
    const unchanged = { outcome: "unchanged", previous: null, ...noRetraction() } as const;
    if (
      previous?.personalSpaces === next?.personalSpaces &&
      previous?.allTeamSpaces === next?.allTeamSpaces
    ) {
      return unchanged;
    }
    const activeEverywhere = isActiveEverywhereByDefault(pkg);
    if (next !== null && activeEverywhere) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: an offer would change nothing.`,
      );
    }
    const thisOffer = and(
      eq(orgPackageOffers.orgId, orgId),
      eq(orgPackageOffers.packageId, packageId),
    );
    if (previous === null) {
      if (pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
      const inserted = await tx
        .insert(orgPackageOffers)
        .values({ orgId, packageId, offeredBy: actor, ...next! })
        .onConflictDoNothing()
        .returning({ packageId: orgPackageOffers.packageId });
      return inserted.length > 0 ? { ...unchanged, outcome: "created" } : unchanged;
    }
    if (next === null) await tx.delete(orgPackageOffers).where(thisOffer);
    else await tx.update(orgPackageOffers).set(next).where(thisOffer);
    const outcome = next === null ? "removed" : "changed";
    // A reach change serializes with the doors, which read the reach under this row.
    await lockOrganizationRow(tx, orgId);
    if (activeEverywhere || !offerReachesBeyond(previous, next)) {
      return { outcome, previous, ...noRetraction() };
    }
    const retraction = await changeReach(tx, orgId, pkg, actor, {
      leavesTeamAxis: previous.allTeamSpaces && next?.allTeamSpaces !== true,
    });
    return { outcome, previous, ...retraction };
  });
}

/** Offer `packageId` with the reach `offer`, idempotently. A narrower reach retracts. */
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
  const { offeredBy, offer, ...rest } = params;
  const { outcome, ...written } = await setOrgOffer({ ...rest, actor: offeredBy }, offer);
  return { created: outcome === "created", ...written };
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
 * offer. The caller removes the disabled schedules' jobs once committed.
 */
export async function withdrawOrgOffer(params: {
  orgId: string;
  packageId: string;
  withdrawnBy: string;
  authorizeHome: PlacementAuthority["authorizeHome"];
}): Promise<{ removed: boolean; disabledScheduleIds: string[]; keptSpaceIds: string[] }> {
  const { withdrawnBy, ...rest } = params;
  const { outcome, disabledScheduleIds, keptSpaceIds } = await setOrgOffer(
    { ...rest, actor: withdrawnBy },
    null,
  );
  return { removed: outcome === "removed", disabledScheduleIds, keptSpaceIds };
}

/**
 * Retract every offer of `orgId` from the spaces matching `spaceFilter` it no longer reaches
 * (a demoted or departed admin's personal space, a personal space turned team space). Under the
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
