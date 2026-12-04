// SPDX-License-Identifier: Apache-2.0

/**
 * "Is this package ACTIVE in this space?" — THE definition, stated twice and
 * nowhere else: once as a SQL expression for the queries that filter or project
 * it, once as a pure in-memory predicate for the callers that already hold the
 * rows. Where a placement comes FROM ({@link placementVia}) is stated here too,
 * once.
 *
 *   activeHere = the placement row's `enabled`, when there IS a row
 *              = the deployment's default OR an offer to the space's
 *                organization that REACHES the space (`org_package_offers`),
 *                when there is none
 *
 * An offer places and activates the package in the spaces it reaches, and nowhere else: every
 * space for `on_by_default`, the personal spaces of the organization's owners and admins for
 * `on_for_admins` (`offerReachesSpaceSql`, `offerReaching`).
 *
 * The ROW ALWAYS WINS. That is why a system package can be switched off per
 * space like any other: an explicit `false` is an operator decision the
 * platform must not overrule, and the row survives every run, so the opt-out
 * is sticky. The one exception is a runtime-bound system integration: it
 * serves the run's own tools, so `deactivatePackage` refuses it. A row is a placement of its own (`placementReadFilter`,
 * `services/package-placement.ts`), so no placement conjunct is needed: a
 * package placed outside its home with `enabled = false` is placed and off.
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
 * (`package-activation-parity.test.ts`) walks every (type × source × row) cell
 * and asserts they answer the same. Everything else PROJECTS one of them — the
 * library's `state` (`package-library.ts`) calls {@link isActiveHere} — so
 * there is no third copy to drift.
 */

import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { packages, spacePackages } from "@appstrate/db/schema";
import type { OrgOfferMode } from "@appstrate/db/schema";
import type { PackageType } from "@appstrate/core/validation";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import { offerReachesSpaceSql } from "./package-placement.ts";

/** The catalog columns the rule reads — every caller already has them. */
export interface ActivatablePackage {
  id: string;
  type: PackageType | string;
  source: string | null;
  /**
   * The offer to the organization AS IT REACHES the space asked about (`org_package_offers`):
   * its mode, or `null` when there is none or it does not reach that space
   * (`listOffersReachingSpace`, `offerReaching`).
   */
  orgOffer: OrgOfferMode | null;
}

/** The integration ids active without a row: the runtime-bound ones, which serve the run's own tools. */
function activeWithoutRowIntegrationIds(): ReadonlySet<string> {
  return new Set(listRuntimeBoundSystemIntegrationIds());
}

/**
 * Is the package active in a space with no row and no offer: the deployment's
 * default alone? An offer to it would change nothing.
 */
export function isActiveByDefault(pkg: Omit<ActivatablePackage, "orgOffer">): boolean {
  if (pkg.type === "integration") return activeWithoutRowIntegrationIds().has(pkg.id);
  return pkg.source === "system";
}

/**
 * Does the deployment alone make the package run in EVERY space: shipped by the
 * platform (`source = 'system'`, placed everywhere) AND active by default?
 */
export function isActiveEverywhereByDefault(pkg: Omit<ActivatablePackage, "orgOffer">): boolean {
  return pkg.source === "system" && isActiveByDefault(pkg);
}

/**
 * Is the package active in a space that holds NO placement row for it?
 *
 * The deployment's default or an offer that reaches the space: the half of the
 * rule that looks at the package rather than at the space's decision.
 */
export function isActiveWithoutRow(pkg: ActivatablePackage): boolean {
  return pkg.orgOffer !== null || isActiveByDefault(pkg);
}

/**
 * The rule, in memory. `row` is the space's placement row, or `undefined` when
 * the space has none.
 */
export function isActiveHere(
  pkg: ActivatablePackage,
  row: { enabled: boolean } | null | undefined,
): boolean {
  return row ? row.enabled : isActiveWithoutRow(pkg);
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
 * placed there. `row` is the space's placement row, or `undefined` when it has
 * none; `pkg.orgOffer` is the offer as it reaches that space. A row an offer
 * no longer explains (withdrawn, or narrowed away from the space) is a row outside the
 * home: `shared`, as `placementReadFilter` reads it. A system package reports `system` unless the
 * offer is what activates it and the space holds no row, or only an offer row.
 */
export function placementVia(
  pkg: ActivatablePackage & { homeSpaceId: string | null },
  spaceId: string,
  row: { placedByOffer: boolean } | null | undefined,
): PlacementVia | null {
  const offered = pkg.orgOffer !== null;
  const activatedByOffer = offered && !isActiveByDefault(pkg);
  // A system package the offer alone activates is `organization`, with no row or only an offer row.
  const offerDecides = activatedByOffer && (!row || row.placedByOffer);
  if (pkg.source === "system" && !offerDecides) return "system";
  if (pkg.homeSpaceId === spaceId) return "home";
  if (row && (!row.placedByOffer || !offered)) return "shared";
  return offered ? "organization" : null;
}

/**
 * The rule, in SQL. Expects a LEFT JOIN of `spacePackages` on (package, the
 * space asked about) — `placementRowJoin` (`services/package-placement.ts`) —
 * and takes that same space as `spaceId` (a value, or a column of the outer
 * query), against which the organization's offer is read. A query that omits it loses the row half silently rather than loudly: every
 * package falls back to the deployment default, which is not the same question.
 *
 * The `IN (…)` list is the runtime-bound integration ids, read from memory at
 * query-build time: it is a boot-time constant (a handful of ids), so inlining
 * it costs nothing and keeps the default identical to the in-memory twin
 * instead of approximating it with `source = 'system'`.
 */
export function activeHereSql(spaceId: string | AnyPgColumn) {
  const runtimeBound = [...activeWithoutRowIntegrationIds()];
  const systemDefault = or(
    and(ne(packages.type, "integration"), eq(packages.source, "system")),
    and(
      eq(packages.type, "integration"),
      runtimeBound.length > 0 ? inArray(packages.id, runtimeBound) : sql`false`,
    ),
  );
  return or(
    and(isNotNull(spacePackages.packageId), eq(spacePackages.enabled, true)),
    and(isNull(spacePackages.packageId), or(systemDefault, offerReachesSpaceSql(spaceId))),
  );
}
