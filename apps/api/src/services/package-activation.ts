// SPDX-License-Identifier: Apache-2.0

/**
 * "Is this package ACTIVE in this space?" — THE definition, stated twice and
 * nowhere else: once as a SQL expression for the queries that filter or project
 * it, once as a pure in-memory predicate for the callers that already hold the
 * rows. Where a placement comes FROM ({@link placementVia}) is stated here too,
 * once.
 *
 *   activeHere = placed here
 *              AND (the placement row's `enabled`, when there IS a row
 *                   | the deployment's default OR the package reaches the space, when there is none)
 *
 * "Placed" and "reaches" are `placedSql` / `packageReachesSpaceSql` (below). The ROW WINS over the
 * default and the reach, so a system package can be switched off per space; a row in a space that
 * does not place the package is inert. A runtime-bound system integration is never switched off.
 *
 * The default WITHOUT a row only ever switches on packages the deployment
 * ships, which are placed everywhere by construction. It is
 * `source = 'system'`, with one narrowing for integrations: the deployment
 * ships dozens of integration packages, and they are catalog entries a space
 * activates deliberately. Reading `source` alone there would switch the whole
 * catalog on in every space. Only the system integrations bound to the runtime
 * ({@link listRuntimeBoundSystemIntegrationIds}) are on without a row: they
 * serve the run's own tools.
 *
 * The two forms are twins, not two rules: a table-driven test
 * (`package-activation-parity.test.ts`) walks every (type × source × row × reach) cell
 * and asserts they answer the same. Everything else PROJECTS one of them — the
 * library's `state` (`package-library.ts`) calls {@link isActiveHere} — so
 * there is no third copy to drift.
 */

import { and, eq, exists, inArray, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgPackageOffers, packages, spacePackages, spaces } from "@appstrate/db/schema";
import { packagePermission } from "@appstrate/core/permissions";
import { packageTypeEnum, type PackageType } from "@appstrate/core/validation";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import { reachesSpaceSql, type OwnerHolds, type SpaceRef } from "./space-reach.ts";

/** The catalog columns the rule reads — every caller already has them. */
export interface PackageDefaults {
  id: string;
  type: PackageType | string;
  source: string | null;
}

export interface ActivatablePackage extends PackageDefaults {
  /** Does the package reach the space asked about (`reachesHereFor`, `services/package-placement.ts`)? */
  offerReachesHere: boolean;
}

export type PlacedPackage = ActivatablePackage & { homeSpaceId: string | null };

/** The integration ids active without a row: the runtime-bound ones, which serve the run's own tools. */
function activeWithoutRowIntegrationIds(): ReadonlySet<string> {
  return new Set(listRuntimeBoundSystemIntegrationIds());
}

/**
 * Is the package active in a space with no row and no offer: the deployment's
 * default alone? An offer to it would change nothing.
 */
export function isActiveByDefault(pkg: PackageDefaults): boolean {
  if (pkg.type === "integration") return activeWithoutRowIntegrationIds().has(pkg.id);
  return pkg.source === "system";
}

/**
 * Does the deployment alone make the package run in EVERY space: shipped by the
 * platform (`source = 'system'`, placed everywhere) AND active by default?
 */
export function isActiveEverywhereByDefault(pkg: PackageDefaults): boolean {
  return pkg.source === "system" && isActiveByDefault(pkg);
}

/**
 * Is the package active in a space that holds NO placement row for it?
 *
 * The deployment's default or a reaching offer: the half of the rule
 * that looks at the package rather than at the space's decision.
 */
export function isActiveWithoutRow(pkg: ActivatablePackage): boolean {
  return pkg.offerReachesHere || isActiveByDefault(pkg);
}

/**
 * The rule, in memory. `row` is the space's placement row, or `undefined` when
 * the space has none.
 */
export function isActiveHere(
  pkg: PlacedPackage,
  spaceId: string,
  row: { enabled: boolean; placedByOffer: boolean } | null | undefined,
): boolean {
  if (!isPlacedHere(pkg, spaceId, row)) return false;
  return row ? row.enabled : isActiveWithoutRow(pkg);
}

export function isPlacedHere(
  pkg: PlacedPackage,
  spaceId: string,
  row: { placedByOffer: boolean } | null | undefined,
): boolean {
  return placementVia(pkg, spaceId, row) !== null;
}

/** How a package reaches a space: `system`, its home, a row outside it (`shared`), or a reach with no row of the space's own (`organization`). */
export type PlacementVia = "home" | "shared" | "system" | "organization";

/** Where a package's presence in a space comes from, or `null` when not placed (`placedSql` in memory); a decision row (`placedByOffer`) places nothing. */
export function placementVia(
  pkg: PlacedPackage,
  spaceId: string,
  row: { placedByOffer: boolean } | null | undefined,
): PlacementVia | null {
  const activatedByOffer = pkg.offerReachesHere && !isActiveByDefault(pkg);
  const offerDecides = activatedByOffer && (!row || row.placedByOffer);
  if (pkg.source === "system" && !offerDecides) return "system";
  if (pkg.homeSpaceId === spaceId) return "home";
  if (row && !row.placedByOffer) return "shared";
  return pkg.offerReachesHere ? "organization" : null;
}

const offerSpace = alias(spaces, "offer_space");

function offeredToSql(spaceId: SpaceRef) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgPackageOffers)
      .innerJoin(offerSpace, eq(offerSpace.orgId, orgPackageOffers.orgId))
      .where(and(eq(orgPackageOffers.packageId, packages.id), eq(offerSpace.id, spaceId))),
  );
}

/** Does the owner read the outer package's type (`<type>:read`) in the team space derived through? */
function ownerReadsPackageSql(holds: OwnerHolds): SQL {
  return or(
    ...packageTypeEnum.options.map((type) =>
      and(eq(packages.type, type), holds(packagePermission(type, "read"))),
    ),
  )!;
}

/**
 * Does the outer package reach the space? A team space: the offer exists; a personal one: it is
 * active in a team space where its owner also reads it (`derived`, off inside that step). The
 * owner's role in their personal space reads all that is placed there, a team's role may not.
 */
export function packageReachesSpaceSql(spaceId: SpaceRef, { derived = true } = {}) {
  return reachesSpaceSql(spaceId, {
    org: sql`(SELECT reach_org.org_id FROM ${spaces} reach_org WHERE reach_org.id = ${spaceId})`,
    team: offeredToSql(spaceId),
    ...(derived
      ? {
          personalVia: (team: SQL, holds: OwnerHolds) =>
            and(activeHereSql(team, { derived: false }), ownerReadsPackageSql(holds))!,
        }
      : {}),
  });
}

/** The ON clause of one placement row: `(this package, THIS space)`; `spaceId` may be a column. */
export function placementRowJoin(packageId: string | AnyPgColumn, spaceId: SpaceRef) {
  return and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, spaceId));
}

/** THE definition of "placed in the space": system, homed there, reached, or a row that is not a decision (`placed_by_offer`). Correlated. */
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

/**
 * {@link isActiveByDefault} in SQL, over the `packages` row. The `IN (…)` list is the runtime-bound
 * integration ids, read from memory at query-build time: a boot-time constant (a handful of ids),
 * so inlining it keeps the default identical to the in-memory twin instead of approximating it
 * with `source = 'system'`.
 */
export function activeByDefaultSql() {
  const runtimeBound = [...activeWithoutRowIntegrationIds()];
  return or(
    and(ne(packages.type, "integration"), eq(packages.source, "system")),
    and(
      eq(packages.type, "integration"),
      runtimeBound.length > 0 ? inArray(packages.id, runtimeBound) : sql`false`,
    ),
  )!;
}

export function activeHereSql(spaceId: SpaceRef, { derived = true } = {}): SQL {
  const rowHere = (...conditions: (SQL | undefined)[]) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(spacePackages)
        .where(and(placementRowJoin(packages.id, spaceId), ...conditions)),
    );
  return and(
    placedSql(spaceId, { derived }),
    or(
      rowHere(eq(spacePackages.enabled, true)),
      and(not(rowHere()), or(activeByDefaultSql(), packageReachesSpaceSql(spaceId, { derived }))),
    ),
  )!;
}
