// SPDX-License-Identifier: Apache-2.0

/**
 * Space-level package management — activate, deactivate, list, and configure
 * packages within a space context.
 *
 * `space_packages` is the placement: one row per (package, space) carrying
 * `enabled`, model, proxy and input settings (RBAC spec §6.10). Outside the home a placement
 * (`placed_by_offer = false`) is created by {@link placePackage}; offer rows and opt-outs by the
 * doors through `offerOnlyRow`. Deactivating keeps a row; the one delete is `withdrawPlacementPairs`.
 * Locks follow the one order of the `oauth-clients.ts` header.
 */

import { eq, and, exists, inArray, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgSelect } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  spacePackages,
  packages,
  packageDistTags,
  packageVersions,
  spaces,
} from "@appstrate/db/schema";
import {
  conflict,
  forbidden,
  invalidRequest,
  notFound,
  parseBody,
  type ResolutionFieldError,
} from "../lib/errors.ts";
import { inputSettingsSchema } from "../lib/jsonb-schemas.ts";
import type { RunSize } from "@appstrate/db/schema";
import {
  getPackageDisplayName,
  orgOrSystemFilter,
  notEphemeralFilter,
} from "../lib/package-helpers.ts";
import { lockOrganizationRow, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { asRecord } from "@appstrate/core/safe-json";
import {
  isRuntimeBoundIntegration,
  isUnauthenticatedIntegration,
  readDefaultTools,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { PackageType } from "@appstrate/core/validation";
import type { ResolvedRunConfig } from "@appstrate/shared-types";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import { spaceListingOrder } from "./space-lookup.ts";
import {
  offerReachesSpaceSql,
  placementReadFilter,
  placementRowJoin,
} from "./package-placement.ts";
import { getLatestVersionId } from "./package-versions.ts";
import { assertRunSizeAllowed } from "./run-limits.ts";
import {
  governingIntegrationManifest,
  readPublishedIntegrationManifests,
} from "./integration-service.ts";
import { isAuthConnectable, readOAuthClientRegistrations } from "./reconnect-methods.ts";
import { loadEffectiveToolCatalog } from "./integration-tool-catalog.ts";
import { userConnectionsBlocked } from "./connection-reach.ts";
import type { AfpsManifestAuth } from "./integration-manifest-helpers.ts";
import {
  inactiveAmong,
  inactiveRequiredIntegrationIds,
  integrationNotActiveMessage,
  translateResolutionError,
  usedIntegrations,
} from "./integration-connection-resolver.ts";
import {
  latestTagJoin,
  selectorlessAgentManifest,
  selectorlessLaunchManifests,
} from "./agent-version-resolver.ts";
import {
  activeHereSql,
  isActiveByDefault,
  isActiveHere,
  isActiveWithoutRow,
  type ActivatablePackage,
  type PackageDefaults,
} from "./package-activation.ts";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import { spaceCoveredByAxis } from "./space-reach.ts";

// ---------------------------------------------------------------------------
// Activate / Deactivate
// ---------------------------------------------------------------------------

/** The placement row of `(space, package)`, `FOR UPDATE` so a concurrent withdrawal cannot delete it under a door's decision. */
async function currentPlacement(tx: Tx, packageId: string, spaceId: string) {
  const [row] = await tx
    .select()
    .from(spacePackages)
    .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, packageId)))
    .limit(1)
    .for("update");
  return row ?? null;
}

/** The catalog row, or an opaque 404. Doors take it FOR SHARE (a home move rewrites the home), offer writers FOR UPDATE. */
export async function lockPlaceablePackage(
  tx: Tx,
  orgId: string,
  packageId: string,
  lock: "share" | "update",
) {
  const [pkg] = await tx
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      draftManifest: packages.draftManifest,
    })
    .from(packages)
    .where(and(eq(packages.id, packageId), orgOrSystemFilter(orgId), notEphemeralFilter()))
    .limit(1)
    .for(lock);
  if (!pkg) throw notFound(`Package '${packageId}' not found in this organization`);
  return pkg;
}

/**
 * {@link lockPlaceablePackage}, then the space's reach; a personal space's reach is re-read behind
 * the organization row lock (shared: it excludes the reach writers only). 404 when the space is
 * not in the organization.
 */
export async function loadPlaceablePackage(tx: Tx, scope: SpaceScope, packageId: string) {
  const pkg = await lockPlaceablePackage(tx, scope.orgId, packageId, "share");
  const readSpace = async () => {
    const [space] = await tx
      .select({
        inPersonalSpace: sql<boolean>`${spaces.ownerUserId} is not null`,
        offerReachesHere: sql<boolean>`${offerReachesSpaceSql(spaces.id, packageId)}`,
      })
      .from(spaces)
      .where(and(eq(spaces.id, scope.spaceId), eq(spaces.orgId, scope.orgId)))
      .limit(1);
    if (!space) throw notFound(`Space '${scope.spaceId}' not found in this organization`);
    return space;
  };
  let space = await readSpace();
  if (space.inPersonalSpace && space.offerReachesHere && pkg.homeSpaceId !== scope.spaceId) {
    await lockOrganizationRow(tx, scope.orgId, "share");
    space = await readSpace();
  }
  return { ...pkg, ...space };
}

/** Placed here without a row — shipped with the deployment, homed here, or reached by an offer to the organization. */
function placedWithoutRow(
  pkg: { source: string | null; homeSpaceId: string | null; offerReachesHere: boolean },
  spaceId: string,
): boolean {
  return pkg.source === "system" || pkg.homeSpaceId === spaceId || pkg.offerReachesHere;
}

/**
 * What a personal space may have switched on: what it creates (the home), what
 * an offer of the organization reaches there and what the deployment runs by
 * default. Nothing is placed there by a share. Switching off is always allowed,
 * so this guards only the writes that turn a package on.
 */
export function mayLandInPersonalSpace(
  pkg: ActivatablePackage & { homeSpaceId: string | null },
  spaceId: string,
): boolean {
  return pkg.homeSpaceId === spaceId || pkg.offerReachesHere || isActiveByDefault(pkg);
}

/** 409 `personal_space_takes_offers_only`: a personal target, refused at every door that would land the package there. */
function personalSpaceTakesOffersOnly(packageId: string) {
  return conflict(
    "personal_space_takes_offers_only",
    `'${packageId}' cannot land in this personal space this way: a personal space takes a package only through the organization's offer to personal spaces (all_personal_spaces on PUT /api/packages/{scope}/{name}/access), besides what it creates and the deployment's defaults.`,
  );
}

/** The agent and its local decision stay locked until the schedule insert or re-arm commits. */
export async function assertScheduleAgentActive(tx: Tx, scope: SpaceScope, packageId: string) {
  const pkg = await loadPlaceablePackage(tx, scope, packageId);
  const placement = await currentPlacement(tx, packageId, scope.spaceId);
  if (!isActiveHere(pkg, placement)) {
    throw notFound(
      `Agent '${packageId}' is unavailable for scheduling in this space. Activate it before enabling a schedule.`,
    );
  }
}

/** Does a row this door creates in `spaceId` stand on the offer only (`placed_by_offer`)? Only an offer that reaches the space can make it so. */
function offerOnlyRow(
  pkg: PackageDefaults & {
    homeSpaceId: string | null;
    inPersonalSpace: boolean;
    offerReachesHere: boolean;
  },
  spaceId: string,
) {
  if (pkg.homeSpaceId === spaceId || !pkg.offerReachesHere) return false;
  return pkg.source !== "system" || (pkg.inPersonalSpace && !isActiveByDefault(pkg));
}

/** Who places a package outside its home: recorded as `shared_by`, plus the route's `<type>:share` rule as a predicate, judged against the locked home. */
export interface PlacementAuthority {
  sharedBy: string;
  authorizeHome: (homeSpaceId: string | null) => boolean;
}

/**
 * The one door that creates a row outside the home (RBAC spec §6.10). Refuses
 * 403 without `<type>:share` in the locked home (checked first, so a caller who
 * no longer governs the package learns nothing), 409 `share_target_is_home`,
 * 409 `personal_space_takes_offers_only` for any personal target, 409
 * `package_has_no_version`. `pkg` comes from `loadPlaceablePackage` for `spaceId` in this
 * transaction. A new row lands as `params.enabled` says; an offer row becomes the space's own,
 * its state kept. Returns `null` when the space already held a row of its own (left untouched).
 */
export async function placePackage(
  tx: Tx,
  pkg: ActivatablePackage & { homeSpaceId: string | null; inPersonalSpace: boolean },
  spaceId: string,
  params: PlacementAuthority & { enabled: boolean },
) {
  if (!params.authorizeHome(pkg.homeSpaceId)) {
    throw forbidden(
      `Placing '${pkg.id}' requires the share permission in its home space — the package moved home while this request was in flight.`,
    );
  }
  if (pkg.homeSpaceId === spaceId) {
    throw conflict(
      "share_target_is_home",
      "This package already lives in that space — sharing it there would place it in itself.",
    );
  }
  // A share never lands in a personal space: only the offer reaches it.
  if (pkg.inPersonalSpace) throw personalSpaceTakesOffersOnly(pkg.id);
  assertNotCoveredByAxis(pkg, spaceId);
  await assertHasPublishedVersion(pkg.id, tx);
  const [row] = await tx
    .insert(spacePackages)
    .values({ spaceId, packageId: pkg.id, enabled: params.enabled, sharedBy: params.sharedBy })
    .onConflictDoUpdate({
      target: [spacePackages.spaceId, spacePackages.packageId],
      set: { placedByOffer: false, sharedBy: params.sharedBy },
      setWhere: eq(spacePackages.placedByOffer, true),
    })
    .returning();
  return row ?? null;
}

/**
 * 409 `space_covered_by_axis` for a team space the offer reaches: the team axis's, where the item
 * doors neither add nor withdraw a placement. `pkg` is {@link loadPlaceablePackage}'s for that space.
 */
export function assertNotCoveredByAxis(pkg: { offerReachesHere: boolean }, spaceId: string) {
  if (pkg.offerReachesHere) {
    throw spaceCoveredByAxis(spaceId, "PUT /api/packages/{scope}/{name}/access");
  }
}

/** 409 `package_has_no_version` unless a version is published; {@link placePackage}'s precondition, exported so callers can ask before a side effect. */
export async function assertHasPublishedVersion(packageId: string, executor: DbOrTx = db) {
  if ((await getLatestVersionId(packageId, executor)) === null) {
    throw conflict(
      "package_has_no_version",
      `Package '${packageId}' has no published version — publish one first, since a package runs its latest published version outside the space that owns it.`,
    );
  }
}

/** The placement as the wire names it, built from the rows just written (a re-read could describe another call's act); same shape as {@link spacePackageSelect}. */
function spacePackageWire(
  row: typeof spacePackages.$inferSelect,
  pkg: { type: PackageType; source: string | null; draftManifest: unknown },
) {
  return {
    packageId: row.packageId,
    generation_config: row.generationConfig,
    modelId: row.modelId,
    proxyId: row.proxyId,
    run_size: row.runSize,
    enabled: row.enabled,
    installed_at: row.installedAt,
    updatedAt: row.updatedAt,
    package_type: pkg.type,
    package_source: pkg.source,
    draft_manifest: pkg.draftManifest,
  };
}

/** What one call to {@link activatePackage} did. */
export interface PackageActivation {
  /** The placement row as it now stands, projected for the wire. */
  placement: ReturnType<typeof spacePackageWire>;
  /** Whether THIS call created the placement row. */
  created: boolean;
  /** Whether THIS call placed the package here through {@link placePackage}. */
  shared: boolean;
  /** Whether the package was ALREADY active here when the call arrived. */
  wasActive: boolean;
}

/**
 * Activate a package in a space: the one door, an upsert that keeps the row's
 * settings (RBAC spec §6.10). An existing row is switched on; with none, the
 * row is created where the package is placed without one (home, system) and
 * elsewhere only via {@link placePackage} with `placeAs`. Without `placeAs` the
 * answer is a 404, never a 403 (the id may be private). `shared` and `wasActive`
 * report what this call did, so audits never claim an act that did not happen.
 */
export async function activatePackage(
  scope: SpaceScope,
  packageId: string,
  opts?: { placeAs?: PlacementAuthority },
): Promise<PackageActivation> {
  // One transaction: the org-visibility check is atomic with the write.
  return db.transaction((tx) => activatePackageWithin(tx, scope, packageId, opts));
}

/**
 * {@link activatePackage}'s body inside the caller's transaction, for the home
 * move. `keepExistingDecision` leaves a
 * destination's existing on/off verdict alone (a move transfers authority, not
 * what a space runs).
 */
export async function activatePackageWithin(
  tx: Tx,
  scope: SpaceScope,
  packageId: string,
  opts?: {
    placeAs?: PlacementAuthority;
    keepExistingDecision?: boolean;
  },
): Promise<PackageActivation> {
  const pkg = await loadPlaceablePackage(tx, scope, packageId);
  const existing = await currentPlacement(tx, packageId, scope.spaceId);
  // The activation rule, read before the write.
  const wasActive = isActiveHere(pkg, existing);
  // Switching on in a personal space is asked before any placement: a sharer
  // gets the refusal, not a row.
  if (pkg.inPersonalSpace && !mayLandInPersonalSpace(pkg, scope.spaceId)) {
    throw personalSpaceTakesOffersOnly(packageId);
  }
  const switchOn = async (created: boolean, shared: boolean) => {
    const [row] = await tx
      .update(spacePackages)
      .set({ enabled: true, updatedAt: new Date() })
      .where(and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, packageId)))
      .returning();
    if (!row) throw notPlacedHere(packageId);
    return { placement: spacePackageWire(row, pkg), created, shared, wasActive };
  };

  if (existing) {
    if (opts?.keepExistingDecision) {
      return {
        placement: spacePackageWire(existing, pkg),
        created: false,
        shared: false,
        wasActive,
      };
    }
    return switchOn(false, false);
  }

  if (placedWithoutRow(pkg, scope.spaceId)) {
    // Upsert: two racing first activations both read no row, and the loser
    // must not 500. `created` may then be true on both sides (one duplicate audit).
    const [row] = await tx
      .insert(spacePackages)
      .values({
        spaceId: scope.spaceId,
        packageId,
        enabled: true,
        placedByOffer: offerOnlyRow(pkg, scope.spaceId),
      })
      .onConflictDoUpdate({
        target: [spacePackages.spaceId, spacePackages.packageId],
        set: opts?.keepExistingDecision
          ? { updatedAt: new Date() }
          : { enabled: true, updatedAt: new Date() },
      })
      .returning();
    if (!row) throw notPlacedHere(packageId);
    return { placement: spacePackageWire(row, pkg), created: true, shared: false, wasActive };
  }

  if (!opts?.placeAs) throw notFound(`Package '${packageId}' not found in this organization`);
  const placed = await placePackage(tx, pkg, scope.spaceId, { ...opts.placeAs, enabled: true });
  if (placed) {
    return { placement: spacePackageWire(placed, pkg), created: true, shared: true, wasActive };
  }
  // A concurrent call placed it first: switch that row on, like any other.
  return switchOn(false, false);
}

/** A declared integration not active where the agent is now on (`warnings[]` of an activation). */
export type ActivationWarning = ResolutionFieldError & { required: boolean };

/**
 * Declared integrations of an agent not active in `spaceId` (`[]` for any other
 * `type`); activates nothing, since that opens credentials to the space.
 */
export async function activationWarnings(
  scope: SpaceScope,
  packageId: string,
  type: PackageType,
): Promise<ActivationWarning[]> {
  return activationWarningsIn(scope.orgId, [scope.spaceId], packageId, type);
}

/** {@link activationWarnings} for each of `spaceIds` in order, the agent's manifest read once. */
export async function activationWarningsIn(
  orgId: string,
  spaceIds: readonly string[],
  packageId: string,
  type: PackageType,
): Promise<ActivationWarning[]> {
  if (type !== "agent" || spaceIds.length === 0) return [];
  const manifest = await selectorlessAgentManifest(packageId);
  if (!manifest) return [];
  const used = await usedIntegrations([manifest], orgId);
  const perSpace = await Promise.all(
    spaceIds.map(async (spaceId) => {
      const [inactive] = await inactiveAmong(used, spaceId);
      return inactive!.map(({ integrationId, required }) => ({
        ...translateResolutionError({
          integrationId,
          code: "integration_not_active",
          message: `${integrationNotActiveMessage(integrationId, spaceId)}; ${
            required
              ? "a launch of this agent here is refused until then."
              : "the run proceeds without it."
          }`,
        }),
        required,
      }));
    }),
  );
  return perSpace.flat();
}

/** 404 unless the deployment default switches the package on with no row. */
function assertActiveWithoutRow(pkg: ActivatablePackage, packageId: string): void {
  if (!isActiveWithoutRow(pkg)) {
    throw notFound(`Package '${packageId}' is not active in this space`);
  }
}

/**
 * Deactivate a package in a space: `enabled = false`, the row and its settings
 * kept. With no row, a default-on package gets a row saying `false` (the sticky
 * opt-out); otherwise 404. `changed` says whether the space's answer moved.
 */
export async function deactivatePackage(
  scope: SpaceScope,
  packageId: string,
): Promise<{ changed: boolean }> {
  return db.transaction(async (tx) => {
    const pkg = await loadPlaceablePackage(tx, scope, packageId);
    if (listRuntimeBoundSystemIntegrationIds().includes(packageId)) {
      throw invalidRequest(
        `'${packageId}' serves the run's own tools and stays active in every space.`,
      );
    }
    const existing = await currentPlacement(tx, packageId, scope.spaceId);
    const wasActive = isActiveHere(pkg, existing);

    if (existing) {
      if (existing.enabled) {
        await tx
          .update(spacePackages)
          .set({ enabled: false, updatedAt: new Date() })
          .where(
            and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, packageId)),
          );
      }
      return { changed: wasActive };
    }

    assertActiveWithoutRow(pkg, packageId);

    await tx
      .insert(spacePackages)
      .values({
        spaceId: scope.spaceId,
        packageId,
        enabled: false,
        placedByOffer: offerOnlyRow(pkg, scope.spaceId),
      })
      .onConflictDoUpdate({
        target: [spacePackages.spaceId, spacePackages.packageId],
        set: { enabled: false, updatedAt: new Date() },
      });
    return { changed: wasActive };
  });
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

// `input_settings` is deliberately not projected: it is read via `AgentDetail.input`.
const spacePackageSelect = {
  packageId: spacePackages.packageId,
  generation_config: spacePackages.generationConfig,
  modelId: spacePackages.modelId,
  proxyId: spacePackages.proxyId,
  run_size: spacePackages.runSize,
  enabled: spacePackages.enabled,
  installed_at: spacePackages.installedAt,
  updatedAt: spacePackages.updatedAt,
  package_type: packages.type,
  package_source: packages.source,
  draft_manifest: packages.draftManifest,
};

/** Every placement row of a space — active and inactive alike. */
export async function listSpacePackages(scope: SpaceScope, type?: PackageType) {
  // `orgOrSystemFilter`: a stray row pointing at another org's package must not
  // surface that package — the projection carries `draft_manifest`.
  const conditions = [eq(spacePackages.spaceId, scope.spaceId), orgOrSystemFilter(scope.orgId)];
  if (type) {
    conditions.push(eq(packages.type, type));
  }

  return db
    .select(spacePackageSelect)
    .from(spacePackages)
    .innerJoin(packages, eq(packages.id, spacePackages.packageId))
    .where(and(...conditions));
}

export async function getSpacePackage(scope: SpaceScope, packageId: string) {
  // Org filter in the WHERE: never an existence oracle.
  const [row] = await db
    .select(spacePackageSelect)
    .from(spacePackages)
    .innerJoin(packages, eq(packages.id, spacePackages.packageId))
    .where(
      and(
        eq(spacePackages.spaceId, scope.spaceId),
        eq(spacePackages.packageId, packageId),
        orgOrSystemFilter(scope.orgId),
      ),
    )
    .limit(1);

  return row ?? null;
}

// ---------------------------------------------------------------------------
// Active packages in a space (single query)
// ---------------------------------------------------------------------------

/**
 * WHERE for "active in this space, of this `type`", org-or-system owned, never
 * an ephemeral shadow. Expects the `spacePackages` join of {@link activeHereSql},
 * which index pages, hints and the run gate all share.
 */
export function activePackagesFilter(
  scope: OrgScope,
  type: PackageType,
  spaceId: string | AnyPgColumn,
) {
  return and(
    eq(packages.type, type),
    orgOrSystemFilter(scope.orgId),
    notEphemeralFilter(),
    activeHereSql(spaceId),
  );
}

/**
 * Narrow `query` (a `$dynamic()` select from `packages`) to the packages of one
 * `type` active in any of `spaceIds`, one row per package ({@link activeSpaceIds}
 * names the spaces). A column `query` selects beyond `packages`' own goes in
 * `groupBy`.
 */
export function activeInSpaces<Q extends PgSelect>(
  query: Q,
  orgId: string,
  spaceIds: readonly string[],
  type: PackageType,
  groupBy: AnyPgColumn[] = [],
) {
  return joinSpacePlacements(query, orgId, spaceIds)
    .where(activePackagesFilter({ orgId }, type, spaces.id))
    .groupBy(packages.id, ...groupBy);
}

/** `query` (a `$dynamic()` select from `packages`) per space of `spaceIds`, with its placement row if any. */
function joinSpacePlacements<Q extends PgSelect>(
  query: Q,
  orgId: string,
  spaceIds: readonly string[],
) {
  return query
    .innerJoin(spaces, and(eq(spaces.orgId, orgId), inArray(spaces.id, [...spaceIds])))
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaces.id));
}

/** Org-or-system, never an ephemeral shadow, placed in the joined space. */
function readablePlacementFilter(orgId: string) {
  return and(orgOrSystemFilter(orgId), notEphemeralFilter(), placementReadFilter(spaces.id));
}

/** Readable placements, including switched-off ones, in home-first space listing order. */
export async function packagePlacementsInSpaces(
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
  type: PackageType,
) {
  if (!spaceIds.length) return [];
  const query = db
    .select({ id: spaces.id, active: sql<boolean>`${activeHereSql(spaces.id)}` })
    .from(packages)
    .$dynamic();
  return joinSpacePlacements(query, orgId, spaceIds)
    .where(and(eq(packages.id, packageId), eq(packages.type, type), readablePlacementFilter(orgId)))
    .orderBy(sql`(${spaces.id} = ${packages.homeSpaceId}) IS TRUE DESC`, ...spaceListingOrder());
}

/** All readable placements of the requested packages in the candidate spaces, including switched-off placements. */
export async function listPackagePlacements(
  orgId: string,
  packageIds: string[],
  spaceIds: string[],
  type: PackageType,
) {
  const query = db.select({ packageId: packages.id, spaceId: spaces.id }).from(packages).$dynamic();
  return joinSpacePlacements(query, orgId, spaceIds)
    .where(
      and(
        inArray(packages.id, packageIds),
        eq(packages.type, type),
        readablePlacementFilter(orgId),
      ),
    )
    .orderBy(...spaceListingOrder());
}

/** The `spaceIds` where every one of `packageIds` is placed, readable and active. */
export async function spacesActiveForAll(
  orgId: string,
  packageIds: readonly string[],
  spaceIds: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(packageIds)];
  if (!wanted.length || !spaceIds.length) return new Set();
  const query = db.select({ spaceId: spaces.id }).from(packages).$dynamic();
  const rows = await joinSpacePlacements(query, orgId, spaceIds)
    .where(
      and(inArray(packages.id, wanted), readablePlacementFilter(orgId), activeHereSql(spaces.id)),
    )
    .groupBy(spaces.id)
    .having(sql`count(*) = ${wanted.length}`);
  return new Set(rows.map((row) => row.spaceId));
}

/**
 * The spaces of {@link activeInSpaces} where a package is active: its home first
 * when it is one of them, then in the order of a space listing
 * ({@link spaceListingOrder}). Never empty: a package is listed for its spaces.
 */
export function activeSpaceIds() {
  return sql<
    string[]
  >`array_agg(${spaces.id} ORDER BY (${spaces.id} = ${packages.homeSpaceId}) IS TRUE DESC, ${sql.join(spaceListingOrder(), sql`, `)})`;
}

/**
 * ORDER BY of the active-package reads, by package id alone: no provenance ranks
 * first, so a model reading any of them is handed no preference. Shared by
 * {@link listActivePackages}, {@link listServedSkillPlacements} and
 * `listActivePackageHints`.
 */
function packageListingOrder() {
  return [packages.id];
}

/**
 * List every package of one `type` any of `spaceIds` runs
 * ({@link activePackagesFilter}): what is switched on there (launchable once
 * its required integrations are active too), one row per package carrying the
 * spaces it is active in ({@link activeSpaceIds}) — ONE statement whatever the
 * number of spaces. Placed-but-off packages belong to
 * the library (`services/package-library.ts`). The projection omits
 * `draft_content`, which an index card never reads; `latestVersionId` answers
 * {@link isPublished}. Ordered by {@link packageListingOrder}.
 */
export async function listActivePackages(
  orgId: string,
  spaceIds: readonly string[],
  type: PackageType,
) {
  if (spaceIds.length === 0) return [];
  const query = db
    .select({
      id: packages.id,
      spaceIds: activeSpaceIds(),
      type: packages.type,
      draftManifest: packages.draftManifest,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      latestVersionId: packageDistTags.versionId,
    })
    .from(packages)
    .leftJoin(packageDistTags, latestTagJoin(packages.id))
    .$dynamic();
  return activeInSpaces(query, orgId, spaceIds, type, [packageDistTags.versionId]).orderBy(
    ...packageListingOrder(),
  );
}

/** Active skill placements and their non-yanked latest archive in one statement.
 * Only shipped trees need the overlay here. An org draft is read under its draft lock.
 */
export async function listServedSkillPlacements(orgId: string, spaceIds: readonly string[]) {
  if (!spaceIds.length) return [];
  const query = db
    .select({
      id: packages.id,
      spaceIds: activeSpaceIds(),
      type: packages.type,
      source: packages.source,
      orgId: packages.orgId,
      draftManifest: sql<unknown>`CASE WHEN ${packages.source} = 'system' THEN ${packages.draftManifest} END`,
      draftContent: sql<
        string | null
      >`CASE WHEN ${packages.source} = 'system' THEN ${packages.draftContent} END`,
      latest: {
        version: packageVersions.version,
        integrity: packageVersions.integrity,
        yanked: packageVersions.yanked,
      },
    })
    .from(packages)
    .leftJoin(packageDistTags, latestTagJoin(packages.id))
    .leftJoin(packageVersions, eq(packageVersions.id, packageDistTags.versionId))
    .$dynamic();
  return activeInSpaces(query, orgId, spaceIds, "skill", [packageVersions.id]).orderBy(
    ...packageListingOrder(),
  );
}

export type ServedSkillPlacement = Awaited<ReturnType<typeof listServedSkillPlacements>>[number];

// ---------------------------------------------------------------------------
// Active-package hints — caller-context for the get_me payload
// ---------------------------------------------------------------------------

/**
 * Fields shared by every active-package hint (agents, skills, …). Per-type
 * extras (an agent's `takes_input`, a skill's `version`) are layered on top by
 * the projection passed to `listActivePackageHints`.
 */
interface PackageHint {
  /** Package identifier, e.g. "@appstrate/triage" / "@appstrate/web-research". */
  packageId: string;
  display_name: string;
  description: string;
  source: string;
  /**
   * True when the package has a published version (a `latest` dist-tag) or is a
   * system package. `false` means draft-only: omitting the version selector at
   * launch answers `404 no_published_version`.
   */
  published: boolean;
  /**
   * Whether THIS caller may write the package, i.e. whether the draft is theirs
   * to run (`version=draft`, `403 draft_not_writable` otherwise).
   *
   * It travels WITH `published` because the pair is one fact for a consumer:
   * `published: false, home_writable: false` is a package nobody but its author
   * can execute, and a caller context that says "draft only — run with
   * version=draft" to such a reader sends it into a 403 loop.
   */
  home_writable: boolean;
}

/** A `latest` dist-tag ({@link latestTagJoin}), or a system package — published by construction. */
export function isPublished(row: { source: string | null; latestVersionId: number | null }) {
  return row.source === "system" || row.latestVersionId != null;
}

export const DEFAULT_PACKAGE_HINT_LIMIT = 15;

/**
 * Options every hint listing takes. `homeWritable` is a callback rather than a
 * context because the rule that answers it (`homeWireForCaller`) needs the Hono
 * request — the caller's role in the package's home space, its view-as persona,
 * its credential ceiling — which this service layer deliberately does not take.
 * It is pure and in-memory, so the row above already carries everything it
 * reads and the listing stays one query.
 */
interface HintOptions {
  limit?: number;
  homeWritable?: (pkg: {
    type: PackageType;
    source: string;
    homeSpaceId: string | null;
  }) => boolean;
}

/**
 * List the packages of one `type` an actor in this space could use, as a
 * bounded hint for the get_me caller context. "Could use" is
 * {@link activePackagesFilter}, the activation half of the run gate: a system
 * package, or a placement row that says `enabled`. Past `limit` the list is
 * withheld whole, since any subset would rank some entries above the rest:
 * `total` and `truncated` send the reader to `search`.
 *
 * Bounded IN SQL. One get_me call runs it twice (agents, then skills): the
 * activation filter and the LIMIT sit in the query, `total` rides along as a
 * window count over the filtered set (evaluated before the LIMIT), and the
 * manifests (`draft_manifest` JSONB) are only selected when the set fits `limit`.
 *
 * The base hint (id/name/description/source) is uniform across package types;
 * `project` layers on the type-specific extras from the manifest. Access gating
 * is NOT enforced here — the caller decides whether to surface the hint, and the
 * run / inline-run route re-validates at invoke time.
 */
async function listActivePackageHints<T extends PackageHint>(
  scope: SpaceScope,
  type: PackageType,
  project: (base: PackageHint, manifest: Record<string, unknown>) => T,
  opts?: HintOptions,
): Promise<{
  items: T[];
  /** Each item's row, same order: what {@link selectorlessLaunchManifests} reads. */
  rows: { source: string | null; draftManifest: unknown; latestVersionId: number | null }[];
  truncated: boolean;
  total: number;
}> {
  const limit = opts?.limit ?? DEFAULT_PACKAGE_HINT_LIMIT;
  const rows = await db
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      draftManifest: sql<unknown>`CASE WHEN count(*) OVER () <= ${limit} THEN ${packages.draftManifest} END`,
      // `latest` dist-tag version id — non-null iff the package has a published
      // version. Lets `published` below be answered without an N+1 (a draft-only
      // agent must be run with `version=draft`).
      latestVersionId: packageDistTags.versionId,
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, scope.spaceId))
    .leftJoin(packageDistTags, latestTagJoin(packages.id))
    .where(activePackagesFilter(scope, type, scope.spaceId))
    .orderBy(...packageListingOrder())
    .limit(limit);

  const total = rows[0]?.total ?? 0;
  const truncated = total > limit;
  const kept = truncated ? [] : rows;

  const items = kept.map((row) => {
    const manifest = asRecord(row.draftManifest) as Record<string, unknown>;
    const base: PackageHint = {
      packageId: typeof manifest.name === "string" ? manifest.name : row.id,
      display_name: typeof manifest.display_name === "string" ? manifest.display_name : "",
      description: typeof manifest.description === "string" ? manifest.description : "",
      source: row.source ?? "local",
      published: isPublished(row),
      // Decided by the CALLER's authority over the package's home, which this
      // service has no context to read — the route resolves it and hands the
      // verdict down. Absent resolver (no HTTP caller) ⇒ nobody authors here.
      home_writable: opts?.homeWritable?.(row) ?? false,
    };
    return project(base, manifest);
  });

  return { items, rows: kept, truncated, total };
}

/** One entry in the active-agent hint exposed via get_me. */
interface ActiveAgentHint extends PackageHint {
  /** Whether the agent declares an input schema with at least one property. */
  takes_input: boolean;
  /** Required integrations not active here, in the selector-less launch's definition. */
  inactive_required_integrations: string[];
}

interface ActiveAgentHintsResult {
  data: ActiveAgentHint[];
  /** True when the catalog exceeded `limit`, `data` then empty (reach it via search). */
  truncated: boolean;
  /** Total active agents. */
  total: number;
}

/**
 * The agents ACTIVE in the space, as a hint for the caller context. Active is not
 * launchable: `inactive_required_integrations` names what the run gate refuses
 * on, and connections are judged at launch only. The caller gates on the
 * `agents:run` permission and the run route re-checks RBAC at invoke time. See
 * {@link listActivePackageHints}.
 */
export async function listActiveAgentHints(
  scope: SpaceScope,
  opts?: HintOptions,
): Promise<ActiveAgentHintsResult> {
  const { items, rows, truncated, total } = await listActivePackageHints(
    scope,
    "agent",
    (base, manifest) => {
      const properties = asRecord(asRecord(asRecord(manifest.input).schema).properties);
      return { ...base, takes_input: Object.keys(properties).length > 0 };
    },
    opts,
  );
  const inactive = await inactiveRequiredIntegrationIds(
    await selectorlessLaunchManifests(rows),
    scope,
  );
  const data = items.map((item, i) => ({
    ...item,
    inactive_required_integrations: inactive[i]!,
  }));
  return { data, truncated, total };
}

/** One entry in the active-skill hint exposed via get_me. */
interface ActiveSkill extends PackageHint {
  /** The skill package's own manifest version, when known — pin a satisfiable
   * `dependencies.skills` range from it. */
  version: string | null;
}

interface ActiveSkillsResult {
  data: ActiveSkill[];
  /** True when the catalog exceeded `limit`, `data` then empty (reach it via search). */
  truncated: boolean;
  /** Total active skills. */
  total: number;
}

/**
 * Active-skill hint for the caller context. Skills are not run directly: the
 * model declares them under an agent manifest's `dependencies.skills`, and the
 * inline-run preflight validates they exist at invoke time. The route gates it
 * on `skills:read`. See {@link listActivePackageHints}.
 */
export async function listActiveSkills(
  scope: SpaceScope,
  opts?: HintOptions,
): Promise<ActiveSkillsResult> {
  const { items, truncated, total } = await listActivePackageHints(
    scope,
    "skill",
    (base, manifest) => ({
      ...base,
      version: typeof manifest.version === "string" ? manifest.version : null,
    }),
    opts,
  );
  return { data: items, truncated, total };
}

/** The run gate: is this package active in this space (RBAC spec §6.10)? The row wins, system packages included; with no row the deployment default decides. Carries the org boundary itself. */
export async function isPackageActiveHere(scope: SpaceScope, packageId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: packages.id })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, scope.spaceId))
    .where(
      and(
        eq(packages.id, packageId),
        orgOrSystemFilter(scope.orgId),
        notEphemeralFilter(),
        activeHereSql(scope.spaceId),
      ),
    )
    .limit(1);

  return !!row;
}

// ---------------------------------------------------------------------------
// Space-package settings (per-space) — single source of truth for everything
// the `space_packages` row carries about one package: the agent's stored
// input values, their locks, and the model/proxy overrides.
// ---------------------------------------------------------------------------

/** Per-space settings for one package — the whole row, projected. */
export interface SpacePackageSettings {
  /**
   * Editor-set default values for the agent's input fields — layer 2 of the
   * input resolution (`services/input-resolution.ts`).
   */
  values: Record<string, unknown>;
  /** Input fields no caller may set at launch. */
  locked: string[];
  modelId: string | null;
  generationConfig: import("@appstrate/core/model-generation").ModelGenerationSettings | null;
  proxyId: string | null;
  /** The run size chosen here, or `null` for the default size. */
  runSize: RunSize | null;
}

/**
 * The `space_packages` row of `(space, package)` as settings, or defaults when
 * none exists. The org boundary is in the query, so another organization's row
 * yields defaults rather than its model and proxy override.
 */
export async function getSpacePackageSettings(
  scope: SpaceScope,
  packageId: string,
): Promise<SpacePackageSettings> {
  const [row] = await db
    .select({
      inputSettings: spacePackages.inputSettings,
      generationConfig: spacePackages.generationConfig,
      modelId: spacePackages.modelId,
      proxyId: spacePackages.proxyId,
      runSize: spacePackages.runSize,
    })
    .from(spacePackages)
    .innerJoin(packages, eq(packages.id, spacePackages.packageId))
    .where(
      and(
        eq(spacePackages.spaceId, scope.spaceId),
        eq(spacePackages.packageId, packageId),
        orgOrSystemFilter(scope.orgId),
      ),
    )
    .limit(1);
  // JSONB read: narrow both members rather than trusting the column's
  // declared `$type`.
  const stored = row?.inputSettings;
  return {
    values: asRecord(stored?.values),
    locked: Array.isArray(stored?.locked) ? stored.locked : [],
    modelId: row?.modelId ?? null,
    generationConfig: row?.generationConfig ?? null,
    proxyId: row?.proxyId ?? null,
    runSize: row?.runSize ?? null,
  };
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Resolved run-config — single source of truth for both the UI's per-space
// agent run and the CLI's `appstrate run @scope/agent` invocation. The
// CLI reads this endpoint after profile resolution to reproduce the UI
// run byte-for-byte (same model, proxy, generation settings) unless the user
// passed an explicit override flag. It carries no VERSION: which bytes run is
// the launch selector's business, not the placement's.
//
// Wire shape lives in `@appstrate/shared-types` so the CLI consumes the
// same interface without redeclaring it.
// ---------------------------------------------------------------------------

/**
 * Resolve the per-space run configuration for `(spaceId,
 * packageId)`. Returns `null` when the space holds no `space_packages` row it
 * may act on for the pair — the caller (route or CLI) decides whether that is
 * a 404 or a "no inheritance, fall back to flags + defaults" signal.
 *
 * The org filter lands in the SQL WHERE (`orgOrSystemFilter`) so a stray
 * association row pointing at another org's package id resolves to `null`
 * instead of leaking its model/proxy override.
 *
 * `input` republishes the row's stored input values and locks — layer 2 of
 * `services/input-resolution.ts`. The CLI needs them because `appstrate run
 * @scope/agent --local` executes the bundle on the caller's machine, where no
 * server-side resolution runs.
 */
export async function getResolvedRunConfig(
  scope: SpaceScope,
  packageId: string,
): Promise<ResolvedRunConfig | null> {
  const [row] = await db
    .select({
      inputSettings: spacePackages.inputSettings,
      generationConfig: spacePackages.generationConfig,
      modelId: spacePackages.modelId,
      proxyId: spacePackages.proxyId,
      draftManifest: packages.draftManifest,
    })
    .from(spacePackages)
    .innerJoin(packages, eq(packages.id, spacePackages.packageId))
    .where(
      and(
        eq(spacePackages.spaceId, scope.spaceId),
        eq(spacePackages.packageId, packageId),
        orgOrSystemFilter(scope.orgId),
      ),
    )
    .limit(1);

  if (!row) return null;

  // JSONB read: narrow both members rather than trusting the column's
  // declared `$type` (same narrowing as `getSpacePackageSettings`).
  const stored = row.inputSettings;

  return {
    generation: row.generationConfig ?? null,
    modelId: row.modelId ?? null,
    proxyId: row.proxyId ?? null,
    input: {
      values: asRecord(stored?.values),
      locked_fields: Array.isArray(stored?.locked) ? stored.locked : [],
    },
  };
}

function notPlacedHere(packageId: string) {
  return notFound(`Package '${packageId}' is not placed in this space`);
}

/**
 * {@link updateSpacePackage}'s `requirePlacement` 404, asked before the caller validates what it
 * will write; a read only, the write re-decides under its locks.
 */
export async function assertPlacedForSettings(scope: SpaceScope, packageId: string): Promise<void> {
  const [space] = await db
    .select({
      placed: sql<boolean>`${or(
        exists(
          db
            .select({ one: sql`1` })
            .from(spacePackages)
            .where(placementRowJoin(packageId, spaces.id)),
        ),
        offerReachesSpaceSql(spaces.id, packageId),
      )}`,
    })
    .from(spaces)
    .where(and(eq(spaces.id, scope.spaceId), eq(spaces.orgId, scope.orgId)))
    .limit(1);
  if (!space?.placed) throw notPlacedHere(packageId);
}

/**
 * Update the per-space settings row: model, proxy, generation settings, input
 * values and an integration's default OAuth client per auth (`clientId: null`
 * removes the auth's entry: the space's client is then resolved when read). Never
 * `enabled` (activation doors own it). The org check shares the write's
 * transaction.
 *
 *   - `requirePlacement: true`: a local row or an organization offer must already exist.
 *   - default: update the row; with none, create it only where the package is
 *     placed without one (home, system or organization offer), preserving the default activation;
 *     in a personal space only where it may run (409 `personal_space_takes_offers_only`).
 *
 * Recording an OAuth client choice where the integration is placed without a row creates the row
 * with its default activation, which then holds like any other per-space setting (model, proxy).
 * Clearing a choice there, with no other update, writes nothing. Withdrawing the placement
 * (`withdrawPlacement`) deletes the row and its OAuth client choices with it, like the model and
 * proxy settings. A space with no choice has its client resolved when read: the org default
 * reaching it, else the one client reaching it, else 409 `oauth_client_default_missing`.
 */
export async function updateSpacePackage(
  scope: SpaceScope,
  packageId: string,
  updates: {
    inputSettings?: { values: Record<string, unknown>; locked: string[] };
    modelId?: string | null;
    generationConfig?: import("@appstrate/core/model-generation").ModelGenerationSettings | null;
    proxyId?: string | null;
    runSize?: RunSize | null;
    oauthClientDefault?: { authKey: string; clientId: string | null };
  },
  /** `tx`: join the caller's transaction instead of opening one. */
  opts?: { requirePlacement?: boolean; tx?: Tx },
): Promise<void> {
  // The operator ceiling binds every door; null clears the size and is always allowed.
  if (updates.runSize) assertRunSizeAllowed(updates.runSize);
  const set: Partial<{
    updatedAt: Date;
    inputSettings: { values: Record<string, unknown>; locked: string[] };
    modelId: string | null;
    generationConfig: import("@appstrate/core/model-generation").ModelGenerationSettings | null;
    proxyId: string | null;
    runSize: RunSize | null;
    oauthClientDefaults: SQL;
  }> = { updatedAt: new Date() };
  // The column's byte cap is enforced here, the one write path, not in a route schema.
  const inputSettings =
    updates.inputSettings === undefined
      ? undefined
      : parseBody(inputSettingsSchema, updates.inputSettings, "input_settings");
  if (inputSettings !== undefined) set.inputSettings = inputSettings;
  if (updates.modelId !== undefined) set.modelId = updates.modelId;
  if (updates.generationConfig !== undefined) set.generationConfig = updates.generationConfig;
  if (updates.proxyId !== undefined) set.proxyId = updates.proxyId;
  if (updates.runSize !== undefined) set.runSize = updates.runSize;
  const clientDefault = updates.oauthClientDefault;
  if (clientDefault !== undefined) {
    set.oauthClientDefaults =
      clientDefault.clientId === null
        ? sql`${spacePackages.oauthClientDefaults} - ${clientDefault.authKey}::text`
        : sql`${spacePackages.oauthClientDefaults} || jsonb_build_object(${clientDefault.authKey}::text, ${clientDefault.clientId}::text)`;
  }

  const work = async (tx: Tx) => {
    // `FOR SHARE`: the home read below decides whether a row may be created.
    const pkg = await loadPlaceablePackage(tx, scope, packageId);

    const existing = await currentPlacement(tx, packageId, scope.spaceId);
    if (existing) {
      await tx
        .update(spacePackages)
        .set(set)
        .where(
          and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, packageId)),
        );
      return;
    }
    // The public settings door accepts a local row or a current organization offer.
    if (opts?.requirePlacement ? !pkg.offerReachesHere : !placedWithoutRow(pkg, scope.spaceId)) {
      throw notPlacedHere(packageId);
    }
    // Clearing a choice that no row holds changes nothing: do not pin the default activation.
    if (
      clientDefault?.clientId === null &&
      Object.values(updates).filter((v) => v !== undefined).length === 1
    )
      return;
    // A personal space holds a row only of what may run there: the deployment's catalog is not offered to it.
    if (pkg.inPersonalSpace && !mayLandInPersonalSpace(pkg, scope.spaceId)) {
      throw personalSpaceTakesOffersOnly(packageId);
    }
    await tx
      .insert(spacePackages)
      .values({
        spaceId: scope.spaceId,
        packageId,
        enabled: isActiveWithoutRow(pkg),
        placedByOffer: offerOnlyRow(pkg, scope.spaceId),
        ...(inputSettings !== undefined ? { inputSettings } : {}),
        ...(updates.modelId !== undefined ? { modelId: updates.modelId } : {}),
        ...(updates.generationConfig !== undefined
          ? { generationConfig: updates.generationConfig }
          : {}),
        ...(updates.proxyId !== undefined ? { proxyId: updates.proxyId } : {}),
        ...(updates.runSize !== undefined ? { runSize: updates.runSize } : {}),
        ...(clientDefault?.clientId
          ? { oauthClientDefaults: { [clientDefault.authKey]: clientDefault.clientId } }
          : {}),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [spacePackages.spaceId, spacePackages.packageId],
        set,
      });
  };
  return opts?.tx ? work(opts.tx) : db.transaction(work);
}

/** An active integration that binds no connection (AFPS §7.2), as `get_me` names it. */
interface UnauthenticatedIntegration {
  integration_package_id: string;
  name: string;
  /** False: no published version, so only a run of a draft reaches it and no tool is called outside a run. */
  published: boolean;
  /** The governing manifest's version, so a caller pins a satisfiable range. */
  version?: string;
  /** AFPS §4.4 `default_tools`: what an agent inherits without a `tools` selection. */
  default_tools?: readonly string[] | "*";
  /**
   * A remote integration only: its tools as the space's policy judges the last stored listing of
   * its server, read without contacting it. `listed_at` null: no listing was ever stored, so the
   * counts cover the declared tools alone.
   */
  tools?: { available: number; pending_approval: number; listed_at: string | null };
}

/** {@link UnauthenticatedIntegration.tools} of one remote integration, from what is stored. */
async function storedToolStanding(
  scope: SpaceScope,
  packageId: string,
  manifest: IntegrationManifest,
): Promise<NonNullable<UnauthenticatedIntegration["tools"]>> {
  const { catalog, snapshots } = await loadEffectiveToolCatalog({
    ...scope,
    packageId,
    manifest,
    connectionIds: [null],
  });
  const count = (status: string) => catalog.filter((entry) => entry.status === status).length;
  return {
    available: count("available"),
    pending_approval: count("pending"),
    // One target (no connection), so at most one snapshot.
    listed_at: snapshots[0]?.listedAt.toISOString() ?? null,
  };
}

/** A hint list given whole or withheld: more than the cap returns no entry, never a prefix. */
function wholeOrWithheld<T>(entries: T[]): { data: T[]; truncated: boolean; total: number } {
  return entries.length > DEFAULT_PACKAGE_HINT_LIMIT
    ? { data: [], truncated: true, total: entries.length }
    : { data: entries, truncated: false, total: entries.length };
}

/**
 * The integrations active here, outside the runtime-bound ones, that `connected` does not name,
 * in two lists sorted by id, each whole or withheld. `connectable`: those for which a connect flow
 * can start ({@link isAuthConnectable} on at least one auth), empty unless the caller `canConnect`;
 * one whose members' connections the space blocks is left out unless the caller `canConfigure`, as
 * connection creation refuses it. `unauthenticated`: those declaring no auths (AFPS §7.2), which
 * bind no connection and so appear in neither `connected` nor `connectable`.
 */
export async function listUnconnectedIntegrations(
  scope: SpaceScope,
  connected: ReadonlySet<string>,
  opts: { canConnect: boolean; canConfigure: boolean },
): Promise<{
  connectable: { data: string[]; truncated: boolean; total: number };
  unauthenticated: { data: UnauthenticatedIntegration[]; truncated: boolean; total: number };
}> {
  const active = await listActivePackages(scope.orgId, [scope.spaceId], "integration");
  const open = active.filter(
    (row) => !connected.has(row.id) && !isRuntimeBoundIntegration(row.draftManifest),
  );
  const openIds = open.map((row) => row.id);
  const published = await readPublishedIntegrationManifests(openIds, scope.orgId);
  const governed = open.flatMap((row) => {
    const manifest = governingIntegrationManifest(row.id, published, row.draftManifest);
    return manifest ? [{ row, manifest }] : [];
  });
  const keyless = governed
    .filter(({ manifest }) => isUnauthenticatedIntegration(manifest))
    .sort((a, b) => a.row.id.localeCompare(b.row.id));
  // A withheld list names no entry, so nothing is read for it.
  const standings =
    keyless.length > DEFAULT_PACKAGE_HINT_LIMIT
      ? []
      : await Promise.all(
          keyless.map(async ({ row, manifest }) =>
            manifest.source?.kind === "remote"
              ? storedToolStanding(scope, row.id, manifest)
              : undefined,
          ),
        );
  const unauthenticated = keyless.map(({ row, manifest }, index): UnauthenticatedIntegration => {
    const defaultTools = readDefaultTools(manifest);
    const tools = standings[index];
    return {
      integration_package_id: row.id,
      name: getPackageDisplayName(row),
      published: published.manifests.has(row.id),
      ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
      ...(defaultTools !== undefined ? { default_tools: defaultTools } : {}),
      ...(tools ? { tools } : {}),
    };
  });

  const authenticated = opts.canConnect
    ? governed.filter(({ manifest }) => !isUnauthenticatedIntegration(manifest))
    : [];
  const authenticatedIds = authenticated.map(({ row }) => row.id);
  const [blocked, registrations] = await Promise.all([
    opts.canConfigure || authenticatedIds.length === 0
      ? []
      : db
          .select({ id: packages.id })
          .from(packages)
          .where(
            and(
              inArray(packages.id, authenticatedIds),
              userConnectionsBlocked(scope.spaceId, packages.id),
            ),
          ),
    authenticatedIds.length === 0
      ? []
      : readOAuthClientRegistrations(scope.orgId, authenticatedIds, [scope.spaceId]),
  ]);
  const blockedIds = new Set(blocked.map((row) => row.id));
  const connectable = authenticated
    .filter(
      ({ row, manifest }) =>
        !blockedIds.has(row.id) &&
        Object.entries(manifest.auths ?? {}).some(([key, auth]) =>
          isAuthConnectable(row.id, manifest, key, auth as AfpsManifestAuth, registrations),
        ),
    )
    .map(({ row }) => row.id)
    .sort();
  return {
    connectable: wholeOrWithheld(connectable),
    unauthenticated: wholeOrWithheld(unauthenticated),
  };
}
