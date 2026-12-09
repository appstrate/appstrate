// SPDX-License-Identifier: Apache-2.0

/** PLACEMENT (RBAC spec §6.9, §6.10): the deployment's, homed here, reached, or a row of the space's own. */

import { and, asc, eq, exists, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, schedules, spacePackages, spaces } from "@appstrate/db/schema";
import { lockOrganizationRow, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { disableSchedules } from "./schedules-naming-connection.ts";
import { activeInTeamSql } from "./package-activation.ts";
import { reachesSpaceSql } from "./space-reach.ts";

/** A space id: a value, a column, or SQL of the outer query. */
export type SpaceRef = string | AnyPgColumn | SQL;

const offerSpace = alias(spaces, "offer_space");

/** Is the outer package offered to the organization of the space `spaceId`? Correlated. */
function offeredToSql(spaceId: SpaceRef) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgPackageOffers)
      .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
      .where(and(eq(orgPackageOffers.packageId, packages.id), eq(offerSpace.id, spaceId))),
  );
}

/**
 * Does the outer package reach the space `spaceId`? A team space: the offer to its organization
 * exists. A personal space: the package is active in a team space of its owner who may run there
 * (`derived`, off inside that step so the rule does not recurse). Correlated; needs the outer
 * `packages`.
 */
export function packageReachesSpaceSql(spaceId: SpaceRef, { derived = true } = {}) {
  return reachesSpaceSql(spaceId, {
    org: sql`(SELECT reach_org.org_id FROM ${spaces} reach_org WHERE reach_org.id = ${spaceId})`,
    team: offeredToSql(spaceId),
    ...(derived ? { personalVia: activeInTeamSql } : {}),
  });
}

/**
 * THE definition of "placed in the space": shipped with the deployment, homed there, reached, or a
 * row of the space's own that is not a decision (`placed_by_offer`). Correlated; needs the outer
 * `packages`; no join of `space_packages` is required.
 */
export function placedSql(spaceId: SpaceRef, { derived = true } = {}) {
  return or(
    eq(packages.source, "system"),
    eq(packages.homeSpaceId, spaceId),
    packageReachesSpaceSql(spaceId, { derived }),
    exists(
      db
        .select({ one: sql`1` })
        .from(spacePackages)
        .where(and(placementRowJoin(packages.id, spaceId), eq(spacePackages.placedByOffer, false))),
    ),
  )!;
}

/** The packages offered to `orgId`, among `packageIds` when given. */
export async function listOfferedPackageIds(
  orgId: string,
  packageIds?: readonly string[],
  executor: DbOrTx = db,
): Promise<Set<string>> {
  if (packageIds?.length === 0) return new Set();
  const rows = await executor
    .select({ packageId: orgPackageOffers.packageId })
    .from(orgPackageOffers)
    .where(
      and(
        eq(orgPackageOffers.orgId, orgId),
        packageIds ? inArray(orgPackageOffers.packageId, [...packageIds]) : undefined,
      ),
    );
  return new Set(rows.map((row) => row.packageId));
}

/**
 * Of `packageIds`, those that reach each space of `spaceIds`, in one query: the one loader behind
 * every in-memory `offerReachesHere`. A space reaching none of them is absent.
 */
export async function reachesHereFor(
  packageIds: readonly string[],
  spaceIds: readonly string[],
  executor: DbOrTx = db,
): Promise<Map<string, Set<string>>> {
  const reached = new Map<string, Set<string>>();
  if (packageIds.length === 0 || spaceIds.length === 0) return reached;
  const rows = await executor
    .select({ packageId: packages.id, spaceId: spaces.id })
    .from(packages)
    .innerJoin(spaces, inArray(spaces.id, [...spaceIds]))
    .where(and(inArray(packages.id, [...packageIds]), packageReachesSpaceSql(spaces.id)));
  for (const row of rows) {
    const set = reached.get(row.spaceId) ?? new Set<string>();
    set.add(row.packageId);
    reached.set(row.spaceId, set);
  }
  return reached;
}

/** The spaces of `orgId` the package is placed in (the home and the deployment's included). */
export async function placedSpaceIds(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
): Promise<string[]> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .innerJoin(packages, eq(packages.id, packageId))
    .where(and(eq(spaces.orgId, orgId), placedSql(spaces.id)));
  return rows.map((row) => row.id);
}

/**
 * The ON clause of every placement-aware join: `(this package, THIS space)`; without the space it
 * means "placed anywhere" (`package-placement-parity.test.ts`). `spaceId` may be a column.
 */
export function placementRowJoin(packageId: string | AnyPgColumn, spaceId: SpaceRef) {
  return and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, spaceId));
}

/** Placed (a row that is not a decision) in a space other than `exceptSpaceId`, or offered? Then the sweeper re-homes it. */
export async function isPlacedElsewhere(
  tx: DbOrTx,
  params: { orgId: string; packageId: string; exceptSpaceId: string },
): Promise<boolean> {
  const { orgId, packageId, exceptSpaceId } = params;
  const [row] = await tx
    .select({ spaceId: spacePackages.spaceId })
    .from(spacePackages)
    .where(
      and(
        eq(spacePackages.packageId, packageId),
        ne(spacePackages.spaceId, exceptSpaceId),
        eq(spacePackages.placedByOffer, false),
      ),
    )
    .limit(1);
  if (row) return true;
  return (await listOfferedPackageIds(orgId, [packageId], tx)).has(packageId);
}

/**
 * What a home move (`PUT …/home`) does to the home it leaves, in the caller's transaction. The
 * caller holds the `packages` row FOR UPDATE and the organization row (shared, "no key update" for
 * an integration, whose clients follow its home), in that order (the `oauth-clients.ts` header),
 * before the home UPDATE key-shares the new home's space row.
 * @returns `kept`: `true` when that space keeps a row of its own (`keep`, a team space the offer
 *   does not reach), `"offer"` when an offer reaches it, else `false`; and the disabled schedules.
 */
export async function reconcilePlacementsAfterRehome(
  tx: Tx,
  params: {
    orgId: string;
    packageId: string;
    newHomeSpaceId: string;
    previousHome: { spaceId: string; keep: boolean };
  },
): Promise<{ kept: boolean | "offer"; disabledScheduleIds: string[] }> {
  const { orgId, packageId, newHomeSpaceId, previousHome } = params;
  await normalizeHomeRow(tx, packageId, newHomeSpaceId);
  if (previousHome.spaceId === newHomeSpaceId) return { kept: false, disabledScheduleIds: [] };
  const { offerSpaceIds, keptSpaceIds, disabledScheduleIds } = await withdrawPlacement(
    tx,
    orgId,
    packageId,
    [previousHome.spaceId],
    { keepUnreached: previousHome.keep },
  );
  const kept = keptSpaceIds.length > 0 ? true : offerSpaceIds.length > 0 ? "offer" : false;
  return { kept, disabledScheduleIds };
}

/** A row in the home is the home's own, never an offer row, whatever it was before the move. */
export async function normalizeHomeRow(tx: Tx, packageId: string, homeSpaceId: string) {
  await tx
    .update(spacePackages)
    .set({ placedByOffer: false })
    .where(placementRowJoin(packageId, homeSpaceId));
}

/**
 * Withdraw `packageId` from `spaceIds`, the reach read under the organization row lock (shared):
 * where the package is still reached a row becomes an offer row (state kept, schedules armed);
 * with `keepUnreached`, a team space's own row stays; elsewhere {@link withdrawPlacementPairs}.
 */
export async function withdrawPlacement(
  tx: Tx,
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
  options: { keepUnreached?: boolean } = {},
): Promise<{ offerSpaceIds: string[]; keptSpaceIds: string[]; disabledScheduleIds: string[] }> {
  if (spaceIds.length === 0)
    return { offerSpaceIds: [], keptSpaceIds: [], disabledScheduleIds: [] };
  await lockOrganizationRow(tx, orgId, "share");
  const keepable = options.keepUnreached
    ? sql<boolean>`${spaces.ownerUserId} is null and ${exists(
        tx
          .select({ one: sql`1` })
          .from(spacePackages)
          .where(placementRowJoin(packageId, spaces.id)),
      )}`
    : sql<boolean>`false`;
  const targets = await tx
    .select({
      id: spaces.id,
      reached: sql<boolean>`${packageReachesSpaceSql(spaces.id)}`,
      keepable,
    })
    .from(spaces)
    .innerJoin(packages, eq(packages.id, packageId))
    .where(inArray(spaces.id, [...spaceIds]));
  const offerSpaceIds = targets.filter((space) => space.reached).map((space) => space.id);
  const keptSpaceIds = targets
    .filter((space) => !space.reached && space.keepable)
    .map((space) => space.id);
  if (offerSpaceIds.length > 0) {
    await tx
      .update(spacePackages)
      .set({ placedByOffer: true, sharedBy: null })
      .where(
        and(
          eq(spacePackages.packageId, packageId),
          inArray(spacePackages.spaceId, offerSpaceIds),
          eq(spacePackages.placedByOffer, false),
        ),
      );
  }
  const { disabledScheduleIds } = await withdrawPlacementPairs(
    tx,
    spaceIds
      .filter((id) => !offerSpaceIds.includes(id) && !keptSpaceIds.includes(id))
      .map((spaceId) => ({ packageId, spaceId })),
  );
  return { offerSpaceIds, keptSpaceIds, disabledScheduleIds };
}

interface PlacementPair {
  packageId: string;
  spaceId: string;
}

/** `(package_id, space_id) IN (…)` over `pairs`, for a table carrying both columns. */
function pairIn(packageId: AnyPgColumn, spaceId: AnyPgColumn, pairs: readonly PlacementPair[]) {
  const values = pairs.map((pair) => sql`(${pair.packageId}, ${pair.spaceId})`);
  return sql`(${packageId}, ${spaceId}) IN (${sql.join(values, sql`, `)})`;
}

/**
 * The one delete of `space_packages` rows: the pairs' rows go, then their armed schedules (row lock
 * before schedule lock, as `assertScheduleAgentActive` and the input-settings writers take them);
 * re-placing does not re-arm them. The caller removes their jobs once committed.
 */
export async function withdrawPlacementPairs(
  tx: Tx,
  pairs: readonly PlacementPair[],
): Promise<{ removed: PlacementPair[]; disabledScheduleIds: string[] }> {
  if (pairs.length === 0) return { removed: [], disabledScheduleIds: [] };
  const removed = await tx
    .delete(spacePackages)
    .where(pairIn(spacePackages.packageId, spacePackages.spaceId, pairs))
    .returning({ packageId: spacePackages.packageId, spaceId: spacePackages.spaceId });
  const armed = await tx
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(pairIn(schedules.packageId, schedules.spaceId, pairs), eq(schedules.enabled, true)))
    .orderBy(asc(schedules.id))
    .for("update");
  const disabledScheduleIds = armed.map((row) => row.id);
  await disableSchedules(tx, disabledScheduleIds, "package_removed");
  return { removed, disabledScheduleIds };
}
