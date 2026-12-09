// SPDX-License-Identifier: Apache-2.0

/**
 * A package OFFERED to its organization (RBAC spec §6.10): placed and active in every team space
 * that holds no `space_packages` row of its own; a row always wins.
 *
 * Locks follow the one order of the `oauth-clients.ts` header; `packages` is FOR UPDATE here, FOR
 * SHARE in the doors.
 */

import { and, eq, exists, isNull, ne, not, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { forbidden, invalidRequest } from "../lib/errors.ts";
import { assertHasPublishedVersion, lockPlaceablePackage, placePackage } from "./space-packages.ts";
import type { ActivationWarning, PlacementAuthority } from "./space-packages.ts";
import {
  activeByDefaultSql,
  isActiveByDefault,
  isActiveEverywhereByDefault,
  packageReachesSpaceSql,
} from "./package-activation.ts";
import {
  listOfferedPackageIds,
  withdrawPlacement,
  withdrawPlacementPairs,
} from "./package-placement.ts";
import { selectorlessAgentManifest } from "./agent-version-resolver.ts";
import { usedIntegrations } from "./integration-connection-resolver.ts";
import type { PackageType } from "@appstrate/core/validation";
import { lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";
import {
  keepUnnameable,
  loadReachSpaces,
  normalizeAccess,
  reachDiff,
  assertAccessSpaceIds,
  sameAccess,
  spaceKind,
  type ReachAccess,
  type SpaceKind,
} from "./space-reach.ts";

const standingRow = alias(spacePackages, "standing_row");

/**
 * Retract a withdrawn offer of `packageId` from the team spaces of `orgId`, under the organization
 * row lock: offer rows go and armed schedules are disabled; the home, the space's own rows and a
 * package active by default stay. Returns the disabled schedules, whose jobs the caller removes.
 */
async function retractOffers(tx: Tx, orgId: string, packageId: string): Promise<string[]> {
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
    .innerJoin(spaces, and(eq(spaces.orgId, orgId), isNull(spaces.ownerUserId)))
    .leftJoin(
      standingRow,
      and(eq(standingRow.packageId, packages.id), eq(standingRow.spaceId, spaces.id)),
    )
    .where(
      and(
        eq(packages.id, packageId),
        not(activeByDefaultSql()),
        or(isNull(packages.homeSpaceId), ne(spaces.id, packages.homeSpaceId)),
        not(packageReachesSpaceSql(spaces.id)),
        or(
          eq(standingRow.placedByOffer, true),
          and(isNull(standingRow.packageId), exists(armedHere)),
        ),
      ),
    );
  return (await withdrawPlacementPairs(tx, leaving)).disabledScheduleIds;
}

/**
 * The team spaces outside the home holding a placement of their own ({@link isExplicitPlacement}):
 * the spaces `PUT …/access` names in `space_ids`, in id order.
 */
async function listExplicitPlacements(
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
  const offered = (await listOfferedPackageIds(orgId, [pkg.id], tx)).has(pkg.id);
  const explicit = await listExplicitPlacements(tx, orgId, pkg);
  const before: ReachAccess = { allTeamSpaces: offered, spaceIds: explicit };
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
 * The one write of a package's access: the offer AND the explicit placements outside the
 * home become `next`, in one transaction; an identical `next` writes nothing. Turning the team axis
 * on makes every explicit placement outside the home an offer row (state kept), unseen ones too.
 * Changing the offer needs `mayOffer`; any call on a homed package needs `placeAs`, under the lock.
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
        `'${packageId}' ships with the deployment and is placed in every space: only the offer applies to it, so space_ids must be empty.`,
        "space_ids",
      );
    }
    // Before anything is compared: a space named but unknown or unseen is refused even when it
    // holds a placement already. A conversion racing this read is refused at the placement.
    const reachSpaces = await loadReachSpaces(orgId, tx);
    assertAccessSpaceIds(requested.spaceIds, {
      spaces: reachSpaces,
      homeSpaceId: pkg.homeSpaceId,
      canName: (id) => destinations.has(id),
    });
    const previous = (await listOfferedPackageIds(orgId, [packageId], tx)).has(packageId);
    const explicit = await listExplicitPlacements(tx, orgId, pkg);
    const canName = (id: string) => destinations.has(id);
    const before: ReachAccess = { allTeamSpaces: previous, spaceIds: explicit };
    const after = keepUnnameable(explicit, requested, canName);
    const visible: ReachAccess = { ...after, spaceIds: after.spaceIds.filter(canName) };
    const base = { before, after, visible, homeSpaceId: pkg.homeSpaceId };
    if (sameAccess(before, after)) {
      return {
        ...base,
        changed: false,
        left: [],
        entered: [],
        activatedSpaceIds: [],
        disabledScheduleIds: [],
      };
    }
    const widened = after.allTeamSpaces && !before.allTeamSpaces;
    const narrowed = before.allTeamSpaces && !after.allTeamSpaces;
    if ((widened || narrowed) && !mayOffer) {
      throw forbidden(
        `Changing whether the organization offers '${packageId}' to its team spaces requires an owner or admin user credential, unconfined to spaces.`,
      );
    }
    if (widened && isActiveEverywhereByDefault(pkg)) {
      throw invalidRequest(
        `'${packageId}' is already active in every space by the deployment's default: widening its offer would change nothing.`,
      );
    }
    // A homed package runs its latest version wherever it is placed: the reach widens only onto one.
    if (widened && pkg.homeSpaceId !== null) await assertHasPublishedVersion(pkg.id, tx);
    // A reach change serializes with the doors, which read the reach under this row.
    await lockOrganizationRow(tx, orgId);
    if (widened) {
      await tx.insert(orgPackageOffers).values({ orgId, packageId, offeredBy: actor });
    } else if (narrowed) {
      await tx
        .delete(orgPackageOffers)
        .where(and(eq(orgPackageOffers.orgId, orgId), eq(orgPackageOffers.packageId, packageId)));
    }
    // A space the offer reached already ran the package: it stays on without being activated anew.
    const activatedSpaceIds: string[] = [];
    for (const spaceId of after.spaceIds.filter((id) => !explicit.includes(id))) {
      const mayActivate = destinations.get(spaceId)!.enabled;
      const target = { ...pkg, inPersonalSpace: false, offerReachesHere: after.allTeamSpaces };
      const row = await placePackage(tx, target, spaceId, {
        ...placeAs,
        enabled: mayActivate || previous,
      });
      if (mayActivate && !previous && row?.enabled) activatedSpaceIds.push(spaceId);
    }
    // A removed space the new offer reaches keeps its row as an offer row (enabled state, settings
    // and schedules kept): with the team axis on, that is every explicit placement.
    const removed = explicit.filter((id) => !after.spaceIds.includes(id));
    const { disabledScheduleIds } = await withdrawPlacement(tx, orgId, packageId, removed);
    if (narrowed) {
      disabledScheduleIds.push(...(await retractOffers(tx, orgId, packageId)));
    }
    const diff = reachDiff(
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
 * The integrations an offered AGENT declares that are not offered with it: a space runs them only
 * once they are placed and active there. Offering activates nothing by cascade; an integration the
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
  const offered = await listOfferedPackageIds(orgId, [
    packageId,
    ...declared.map((req) => req.integrationId),
  ]);
  if (!offered.has(packageId)) return [];
  return declared
    .filter(
      (req) =>
        !offered.has(req.integrationId) &&
        !isActiveByDefault({ id: req.integrationId, type: "integration", source: null }),
    )
    .map(({ integrationId, required }) => ({
      field: `integrations.${integrationId}`,
      code: "integration_not_offered",
      title: "Integration Not Offered",
      message: `'${integrationId}' is not offered to every space this agent is offered to: a space runs it only once it is placed there; ${
        required
          ? "a launch of this agent where it is not active is refused."
          : "a run where it is not active proceeds without it."
      }`,
      required,
    }));
}
