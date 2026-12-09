// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every space the
 * offer reaches that holds no `space_packages` row of its own; a row always wins.
 *
 * Locks follow the one order of the `oauth-clients.ts` header; `packages` is FOR UPDATE here, FOR
 * SHARE in the doors.
 */

import { and, eq, exists, inArray, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import { assertHasPublishedVersion, lockPlaceablePackage, placePackage } from "./space-packages.ts";
import type { ActivationWarning, PlacementAuthority } from "./space-packages.ts";
import {
  activeByDefaultSql,
  isActiveByDefault,
  isActiveEverywhereByDefault,
} from "./package-activation.ts";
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
  namedReachDiff,
  assertAccessSpaceIds,
  reachesKind,
  sameAccess,
  spaceKind,
  type ReachAccess,
  type SpaceKind,
} from "./space-reach.ts";

const standingRow = alias(spacePackages, "standing_row");

/**
 * Retract the packages matching `offered` from the spaces matching `lost` their offer no longer
 * reaches, under the organization row lock: offer rows go and armed schedules are disabled there,
 * a row-less space included; the home, the space's own rows and a package the deployment activates
 * by default (it still runs there) stay. The caller removes the jobs.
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
        not(activeByDefaultSql()),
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
 * The team spaces outside the home holding a placement of their own ({@link isExplicitPlacement}):
 * the spaces `PUT …/access` names in `space_ids`, in id order.
 */
export async function listExplicitPlacements(
  tx: Tx,
  orgId: string,
  pkg: { id: string; source: string | null; homeSpaceId: string | null },
): Promise<string[]> {
  const rows = await tx
    .select({
      spaceId: spacePackages.spaceId,
      placedByOffer: spacePackages.placedByOffer,
      ownerUserId: spaces.ownerUserId,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    // Offer rows (one per personal space under the personal axis) are never explicit: not loaded.
    .where(
      and(
        eq(spacePackages.packageId, pkg.id),
        eq(spacePackages.placedByOffer, false),
        eq(spaces.orgId, orgId),
      ),
    );
  return rows
    .filter((row) => isExplicitPlacement(pkg, { ...row, kind: spaceKind(row) }))
    .map((row) => row.spaceId)
    .sort();
}

/** The two ends of a one-space access change, as the access door records them. */
export interface OneSpaceAccessChange {
  homeSpaceId: string | null;
  before: ReachAccess;
  after: ReachAccess;
}

/** The access a package stands on before a one-space change, and the one the change leaves it on. */
export async function oneSpaceAccessChange(
  tx: Tx,
  orgId: string,
  pkg: { id: string; source: string | null; homeSpaceId: string | null },
  spaceId: string,
  change: "add" | "remove",
): Promise<OneSpaceAccessChange> {
  const offer = (await listOrgOffers(orgId, [pkg.id], tx)).get(pkg.id) ?? null;
  const explicit = await listExplicitPlacements(tx, orgId, pkg);
  const before: ReachAccess = {
    allPersonalSpaces: offer?.allPersonalSpaces ?? false,
    allTeamSpaces: offer?.allTeamSpaces ?? false,
    spaceIds: explicit,
  };
  const spaceIds =
    change === "add"
      ? [...new Set([...explicit, spaceId])].sort()
      : explicit.filter((id) => id !== spaceId);
  return { homeSpaceId: pkg.homeSpaceId, before, after: { ...before, spaceIds } };
}

/** Is `row` a placement of the space's own, outside the home? A system package's rows never are. */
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
 * home become `next`, in one transaction; an identical `next` writes nothing. Turning the team axis
 * on makes every explicit placement outside the home an offer row (state kept), unseen ones too.
 * Changing an axis needs `mayOffer`; any call on a homed package needs `placeAs`, under the lock.
 *
 * @param destinations the spaces the caller can see, with whether it may activate there; a chosen
 *   space outside it is a 404, and a stored one outside it is kept while the team axis stays off.
 * @returns `before`/`after` with every space (the audit's), `visible` (the answer), the spaces left
 *   and entered, the added spaces landed ON where the caller may activate, and the schedules
 *   disabled, whose jobs the caller removes once committed.
 * @throws 403; 400 for a wider offer on a package active by default or `space_ids` on a system
 *   package; 404; 409 `package_has_no_version`; {@link placePackage}'s refusals.
 */
export async function setPackageAccess(params: {
  orgId: string;
  packageId: string;
  actor: string;
  next: ReachAccess;
  mayOffer: boolean;
  placeAs: PlacementAuthority;
  destinations: ReadonlyMap<string, { enabled: boolean }>;
}): Promise<{
  before: ReachAccess;
  after: ReachAccess;
  visible: ReachAccess;
  changed: boolean;
  homeSpaceId: string | null;
  left: string[];
  entered: string[];
  /** The personal spaces left and entered: their own audit, never named in the home's. */
  unnamedLeft: string[];
  unnamedEntered: string[];
  activatedSpaceIds: string[];
  disabledScheduleIds: string[];
}> {
  const { orgId, packageId, actor, mayOffer, placeAs, destinations } = params;
  const requested = normalizeAccess(params.next);
  return db.transaction(async (tx) => {
    const pkg = await lockPlaceablePackage(tx, orgId, packageId, "update");
    if (pkg.source !== "system" && !placeAs.authorizeHome(pkg.homeSpaceId)) {
      throw forbidden(
        `Changing the access of '${packageId}' requires the share permission in its home space — the package moved home while this request was in flight.`,
      );
    }
    if (pkg.source === "system" && requested.spaceIds.length > 0) {
      throw invalidRequest(
        `'${packageId}' ships with the deployment and is placed in every space: only the offer's axes apply to it, so space_ids must be empty.`,
        "space_ids",
      );
    }
    // Before anything is compared: a space named but unknown or unseen is refused even when it
    // holds a placement already. A conversion racing this read is refused at the placement.
    assertAccessSpaceIds(requested.spaceIds, {
      spaces: await loadReachSpaces(orgId, tx),
      homeSpaceId: pkg.homeSpaceId,
      canName: (id) => destinations.has(id),
    });
    const previous = (await listOrgOffers(orgId, [packageId], tx)).get(packageId) ?? null;
    const explicit = await listExplicitPlacements(tx, orgId, pkg);
    const canName = (id: string) => destinations.has(id);
    const before: ReachAccess = {
      allPersonalSpaces: previous?.allPersonalSpaces ?? false,
      allTeamSpaces: previous?.allTeamSpaces ?? false,
      spaceIds: explicit,
    };
    const after = keepUnnameable(explicit, requested, canName);
    const visible: ReachAccess = { ...after, spaceIds: after.spaceIds.filter(canName) };
    const base = { before, after, visible, homeSpaceId: pkg.homeSpaceId };
    if (sameAccess(before, after)) {
      return {
        ...base,
        changed: false,
        left: [],
        entered: [],
        unnamedLeft: [],
        unnamedEntered: [],
        activatedSpaceIds: [],
        disabledScheduleIds: [],
      };
    }
    const nextOffer = hasAnyAxis(after)
      ? { allPersonalSpaces: after.allPersonalSpaces, allTeamSpaces: after.allTeamSpaces }
      : null;
    const axesChanged =
      before.allPersonalSpaces !== after.allPersonalSpaces ||
      before.allTeamSpaces !== after.allTeamSpaces;
    if (axesChanged && !mayOffer) {
      throw forbidden(
        `Changing which spaces the organization offers '${packageId}' to requires an owner or admin user credential, unconfined to spaces.`,
      );
    }
    if (offerReachesBeyond(nextOffer, previous) && isActiveEverywhereByDefault(pkg)) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: widening its offer would change nothing.`,
      );
    }
    // A homed package runs its latest version wherever it is placed: the reach widens only onto one.
    if (pkg.homeSpaceId !== null && offerReachesBeyond(nextOffer, previous)) {
      await assertHasPublishedVersion(pkg.id, tx);
    }
    // A reach change serializes with the doors, which read the reach under this row.
    await lockOrganizationRow(tx, orgId);
    // Kinds and reach judged once, not per space: this package row (FOR UPDATE) and the organization
    // row (NO KEY UPDATE) exclude the offer writers and the conversions that would change them.
    const reachSpaces = await loadReachSpaces(orgId, tx);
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
    const kindOf = new Map(reachSpaces.map((space) => [space.id, space.kind]));
    // An added space is a team space (a personal one is refused), placed after the offer is
    // rewritten: one the team axis reached ran the package without a row, and keeps running it
    // without being activated anew.
    const wasReached = previous !== null && reachesKind(previous, "team");
    const activatedSpaceIds: string[] = [];
    for (const spaceId of after.spaceIds.filter((id) => !explicit.includes(id))) {
      const mayActivate = destinations.get(spaceId)!.enabled;
      const kind = kindOf.get(spaceId);
      if (!kind) throw notFound(`Space '${spaceId}' not found in this organization`);
      const target = {
        ...pkg,
        inPersonalSpace: kind === "personal",
        offerReachesHere: nextOffer !== null && reachesKind(nextOffer, kind),
      };
      const row = await placePackage(tx, target, spaceId, {
        ...placeAs,
        enabled: mayActivate || wasReached,
      });
      if (mayActivate && !wasReached && row?.enabled) activatedSpaceIds.push(spaceId);
    }
    // A removed space the new offer reaches keeps its row as an offer row (enabled state, settings
    // and schedules kept): with the team axis on, that is every explicit placement.
    const removed = explicit.filter((id) => !after.spaceIds.includes(id));
    const { disabledScheduleIds } = await withdrawPlacement(tx, orgId, packageId, removed);
    if (axesChanged && offerReachesBeyond(previous, nextOffer)) {
      const retracted = await retractOffers(
        tx,
        eq(packages.id, packageId),
        eq(spaces.orgId, orgId),
      );
      disabledScheduleIds.push(...retracted.disabledScheduleIds);
    }
    const diff = namedReachDiff(
      before,
      after,
      reachSpaces.filter((space) => space.id !== pkg.homeSpaceId),
    );
    return {
      ...base,
      changed: true,
      ...diff,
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
