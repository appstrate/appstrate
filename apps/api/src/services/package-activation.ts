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
 * "Placed" and "reaches" are `placedSql` / `packageReachesSpaceSql` (`services/package-placement.ts`):
 * a team space is reached by the organization's offer, a personal space by a package active in a
 * team space of its owner. The ROW WINS over the default and the reach. That is why a system
 * package can be switched off per space like any other: an explicit `false` is a decision the
 * platform must not overrule, and the row survives every run, so the opt-out is sticky. A row in a
 * space that does not place the package (a personal space's decision whose owner left the team) is
 * inert. The one exception is a runtime-bound system integration: it serves the run's own tools,
 * so `deactivatePackage` refuses it.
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
import { db } from "@appstrate/db/client";
import { packages, spacePackages } from "@appstrate/db/schema";
import type { PackageType } from "@appstrate/core/validation";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import {
  packageReachesSpaceSql,
  placedSql,
  placementRowJoin,
  type SpaceRef,
} from "./package-placement.ts";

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

/** An activatable package with the home that decides where it is placed. */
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

/** `placedSql` in memory: does something place the package in the space? */
export function isPlacedHere(
  pkg: PlacedPackage,
  spaceId: string,
  row: { placedByOffer: boolean } | null | undefined,
): boolean {
  return placementVia(pkg, spaceId, row) !== null;
}

/**
 * How a package reaches a space: `system`, its home, a row outside it
 * (`shared`), or an offer to the organization with no row of the space's own
 * (`organization`). A system integration activated solely by the offer also
 * reports `organization` (§6.8).
 */
export type PlacementVia = "home" | "shared" | "system" | "organization";

/**
 * Where a package's presence in a space comes from, or `null` when it is not
 * placed there (`placedSql` in memory). `row` is the space's placement row, or
 * `undefined` when it has none; a row that is only a decision (`placedByOffer`) places nothing
 * the space is not reached by. A system package reports `system` unless the
 * reach is what activates it and the space holds no row, or only a decision row.
 */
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

/**
 * The rule, in SQL, correlated to the outer `packages`; `spaceId` is the space asked about (a
 * value, or a column of the outer query). It reads the space's placement row itself, so no join is
 * needed. `derived: false` is the team-space form a personal space derives through
 * ({@link activeInTeamSql}).
 */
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

/** The rule in the team space `team` (a column of the outer query): what a personal space derives through. */
export function activeInTeamSql(team: SQL): SQL {
  return activeHereSql(team, { derived: false });
}
