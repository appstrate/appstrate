// SPDX-License-Identifier: Apache-2.0

/**
 * "Which settings does this package run with in this space?" — THE definition, as SQL and as a pure
 * function (`package-settings-parity.test.ts` holds them equal), over the space's level
 * (`space_packages`) and the organization's (`org_package_settings`), which every space inherits.
 *   model, proxy, run size  = the space's own, else the organization's (else the org-wide default)
 *   generation settings     = the layer naming the model; with none, the space's, else the org's
 *   input values            = per field, the space's, else the organization's
 *   locked inputs           = the space's alone
 *   block user connections  = either level's block, each lifted for its own governor (SQL only:
 *                              `userConnectionsBlocked`, `resolvePackageSettings` leaves it out)
 */

import { and, eq, exists, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  orgPackageSettings,
  packages,
  spacePackages,
  spaces,
  type RunSize,
} from "@appstrate/db/schema";
import { asRecord } from "@appstrate/core/safe-json";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { orgOrSystemFilter } from "../lib/package-helpers.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { placementRowJoin } from "./package-placement.ts";
import { effectiveRunSize } from "./run-limits.ts";

/** The organization's level of a package's settings: defaults only, never locks. */
export interface OrgPackageSettings {
  modelId: string | null;
  generationConfig: ModelGenerationSettings | null;
  proxyId: string | null;
  /** `null`: the default size. */
  runSize: RunSize | null;
  blockUserConnections: boolean;
  /** Default input values: layer 2 of `services/input-resolution.ts`. */
  values: Record<string, unknown>;
}

/** A space's own settings: the organization's fields, plus the input fields it locked. */
export interface SpacePackageSettings extends OrgPackageSettings {
  locked: string[];
}

/** The organization's level of a package with no row; a fresh object on every call. */
export function emptyOrgSettings(): OrgPackageSettings {
  return {
    modelId: null,
    generationConfig: null,
    proxyId: null,
    runSize: null,
    blockUserConnections: false,
    values: {},
  };
}

type StoredOrgField = Exclude<
  keyof typeof orgPackageSettings.$inferSelect,
  "orgId" | "packageId" | "updatedAt"
>;

/** Each settings column of `org_package_settings` and its field; a new column fails to compile without one. */
export const ORG_SETTINGS_FIELDS = {
  modelId: "modelId",
  generationConfig: "generationConfig",
  proxyId: "proxyId",
  runSize: "runSize",
  blockUserConnections: "blockUserConnections",
  inputValues: "values",
} as const satisfies Record<StoredOrgField, keyof OrgPackageSettings>;

/**
 * The settings a package runs with; the block, which depends on who lifts it, is read apart.
 * `modelIds` / `proxyIds` are the candidates behind `modelId` / `proxyId`, in the order a run tries
 * them (the space's, then the organization's): one that is unavailable when the run starts is
 * skipped to the next level, never to the instance's default.
 */
export type PackageSettingsInForce = Omit<SpacePackageSettings, "blockUserConnections"> & {
  modelIds: string[];
  proxyIds: string[];
};

/** `!= null`, as the SQL's IS NOT NULL: an empty string still names a level. */
const named = (id: string | null | undefined): id is string => id != null;

/** The level whose generation settings a model rides on: the one naming the model, else the space's own, else the organization's. */
function modelLayerName(
  space: SpacePackageSettings | null,
  org: OrgPackageSettings | null,
): "space" | "organization" {
  if (named(space?.modelId)) return "space";
  if (named(org?.modelId)) return "organization";
  return space?.generationConfig != null ? "space" : "organization";
}

/** The rule, in memory. A `null` layer is a level holding no row. */
export function resolvePackageSettings(
  space: SpacePackageSettings | null,
  org: OrgPackageSettings | null,
): PackageSettingsInForce {
  const modelLayer = modelLayerName(space, org) === "space" ? space : org;
  return {
    modelId: space?.modelId ?? org?.modelId ?? null,
    modelIds: [space?.modelId, org?.modelId].filter(named),
    generationConfig: modelLayer?.generationConfig ?? null,
    proxyId: space?.proxyId ?? org?.proxyId ?? null,
    proxyIds: [space?.proxyId, org?.proxyId].filter(named),
    runSize: space?.runSize ?? org?.runSize ?? null,
    values: { ...org?.values, ...space?.values },
    locked: space?.locked ?? [],
  };
}

/** Which level a setting in force comes from; `default`: neither names one. */
export type SettingSource = "space" | "organization" | "default";

/** A setting in force and where it comes from: the member every read of a space's settings carries. */
export interface InForce<T> {
  value: T;
  source: SettingSource;
}

/** The model, proxy and run size in force (a space package's `in_force`). */
export interface ScalarsInForce {
  model: InForce<{ modelId: string | null; generation: ModelGenerationSettings | null }>;
  proxy: InForce<string | null>;
  run_size: InForce<RunSize>;
}

/** The input values in force, merged, and the level each field comes from. */
export interface InputInForce {
  values: Record<string, unknown>;
  sources: Record<string, "space" | "organization">;
}

const sourceOf = (space: unknown, org: unknown): SettingSource =>
  space != null ? "space" : org != null ? "organization" : "default";

/**
 * {@link resolvePackageSettings} with the level behind each setting, run size held under the
 * operator ceiling as a run applies it: what every read of a space's settings shows as in force.
 */
export function scalarsInForce(
  space: SpacePackageSettings | null,
  org: OrgPackageSettings | null,
): ScalarsInForce {
  const settings = resolvePackageSettings(space, org);
  const layer = modelLayerName(space, org) === "space" ? space : org;
  return {
    model: {
      value: { modelId: settings.modelId, generation: settings.generationConfig },
      source:
        settings.modelId == null && settings.generationConfig == null
          ? "default"
          : named(settings.modelId)
            ? sourceOf(space?.modelId, org?.modelId)
            : layer === space
              ? "space"
              : "organization",
    },
    proxy: { value: settings.proxyId, source: sourceOf(space?.proxyId, org?.proxyId) },
    run_size: {
      value: effectiveRunSize(settings.runSize),
      source: sourceOf(space?.runSize, org?.runSize),
    },
  };
}

/** The input values in force: per field, the space's own, else the organization's. */
export function inputInForce(
  space: SpacePackageSettings | null,
  org: OrgPackageSettings | null,
): InputInForce {
  const sources: Record<string, "space" | "organization"> = {};
  for (const field of Object.keys(org?.values ?? {})) sources[field] = "organization";
  for (const field of Object.keys(space?.values ?? {})) sources[field] = "space";
  return { values: resolvePackageSettings(space, org).values, sources };
}

/** The ON clause joining the organization's row of a package; `orgId` may be a column. */
export function orgSettingsJoin(packageId: string | AnyPgColumn, orgId: string | AnyPgColumn): SQL {
  return and(eq(orgPackageSettings.packageId, packageId), eq(orgPackageSettings.orgId, orgId))!;
}

/** The model in force, in SQL, over both rows LEFT JOINed (`placementRowJoin`, {@link orgSettingsJoin}). */
export const modelInForceSql = sql<
  string | null
>`COALESCE(${spacePackages.modelId}, ${orgPackageSettings.modelId})`;

type SettingsLevel = "space" | "organization";

/** The levels whose block on members' own connections a caller lifts. */
export type BlockLifts = Record<SettingsLevel, boolean>;

/** Lifts nothing: what a run's binding and an unprivileged member get. */
export const NO_BLOCK_LIFTS: BlockLifts = { space: false, organization: false };

const BLOCK_FLAGS: Record<SettingsLevel, SQL> = {
  space: sql`COALESCE(${spacePackages.blockUserConnections}, false)`,
  organization: sql`COALESCE(${orgPackageSettings.blockUserConnections}, false)`,
};

// Aliased: a caller may pass a column of its own `spaces` as the space.
const blockSpace = alias(spaces, "block_space");

/**
 * Members' own connections to the integration are blocked in the space at a level `lifts` leaves.
 * Both arguments may be outer columns, except of `space_packages` and `org_package_settings`.
 */
export function userConnectionsBlocked(
  spaceId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
  lifts: BlockLifts = NO_BLOCK_LIFTS,
): SQL {
  const levels = (Object.keys(BLOCK_FLAGS) as SettingsLevel[]).filter((level) => !lifts[level]);
  if (levels.length === 0) return sql`FALSE`;
  return exists(
    db
      .select({ one: sql`1` })
      .from(blockSpace)
      .leftJoin(
        spacePackages,
        sql`${spacePackages.spaceId} = ${blockSpace.id} AND ${spacePackages.packageId} = ${integrationId}`,
      )
      .leftJoin(
        orgPackageSettings,
        sql`${orgPackageSettings.orgId} = ${blockSpace.orgId} AND ${orgPackageSettings.packageId} = ${integrationId}`,
      )
      .where(
        and(sql`${blockSpace.id} = ${spaceId}`, or(...levels.map((level) => BLOCK_FLAGS[level]))),
      ),
  );
}

/** The level {@link userConnectionsBlocked} blocks at (the space's first), or `null`. */
export async function userConnectionsBlockedBy(
  spaceId: string,
  integrationId: string,
  lifts: BlockLifts,
): Promise<SettingsLevel | null> {
  const only = (level: SettingsLevel): BlockLifts => ({
    space: level !== "space" || lifts.space,
    organization: level !== "organization" || lifts.organization,
  });
  const [row] = await db
    .select({
      level: sql<SettingsLevel | null>`CASE
        WHEN ${userConnectionsBlocked(spaceId, integrationId, only("space"))} THEN 'space'
        WHEN ${userConnectionsBlocked(spaceId, integrationId, only("organization"))} THEN 'organization'
      END`,
    })
    .from(spaces)
    .where(eq(spaces.id, spaceId));
  return row?.level ?? null;
}

/** The narrowed input document of a `space_packages` row (JSONB: never trust the `$type`). */
export function readInputSettings(stored: unknown): {
  values: Record<string, unknown>;
  locked: string[];
} {
  const doc = asRecord(stored);
  return {
    values: asRecord(doc.values),
    locked: Array.isArray(doc.locked) ? (doc.locked as string[]) : [],
  };
}

/**
 * Both levels of a package's settings for a space, in one query, each `null` when absent. The org
 * boundary is in the query: another organization's package yields two `null`s.
 */
export async function readPackageSettingLayers(
  scope: SpaceScope,
  packageId: string,
  executor: DbOrTx = db,
): Promise<{ space: SpacePackageSettings | null; organization: OrgPackageSettings | null }> {
  const [row] = await executor
    .select({
      space: {
        packageId: spacePackages.packageId,
        inputSettings: spacePackages.inputSettings,
        modelId: spacePackages.modelId,
        generationConfig: spacePackages.generationConfig,
        proxyId: spacePackages.proxyId,
        runSize: spacePackages.runSize,
        blockUserConnections: spacePackages.blockUserConnections,
      },
      organization: {
        packageId: orgPackageSettings.packageId,
        inputValues: orgPackageSettings.inputValues,
        modelId: orgPackageSettings.modelId,
        generationConfig: orgPackageSettings.generationConfig,
        proxyId: orgPackageSettings.proxyId,
        runSize: orgPackageSettings.runSize,
        blockUserConnections: orgPackageSettings.blockUserConnections,
      },
    })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, scope.spaceId))
    .leftJoin(orgPackageSettings, orgSettingsJoin(packages.id, scope.orgId))
    .where(and(eq(packages.id, packageId), orgOrSystemFilter(scope.orgId)))
    .limit(1);
  const space = row?.space?.packageId ? row.space : null;
  const organization = row?.organization?.packageId ? row.organization : null;
  return {
    space: space && {
      modelId: space.modelId,
      generationConfig: space.generationConfig,
      proxyId: space.proxyId,
      runSize: space.runSize,
      blockUserConnections: space.blockUserConnections === true,
      ...readInputSettings(space.inputSettings),
    },
    organization: organization && orgLayerOf(organization),
  };
}

/** An `org_package_settings` row as a layer. */
export function orgLayerOf(row: {
  modelId: string | null;
  generationConfig: ModelGenerationSettings | null;
  proxyId: string | null;
  runSize: RunSize | null;
  blockUserConnections: boolean | null;
  inputValues: unknown;
}): OrgPackageSettings {
  return {
    modelId: row.modelId,
    generationConfig: row.generationConfig,
    proxyId: row.proxyId,
    runSize: row.runSize,
    blockUserConnections: row.blockUserConnections === true,
    values: asRecord(row.inputValues),
  };
}

/** A `space_packages` row as the space's layer. */
export function spaceLayerOf(row: {
  modelId: string | null;
  generationConfig: ModelGenerationSettings | null;
  proxyId: string | null;
  runSize: RunSize | null;
  blockUserConnections: boolean | null;
  inputSettings: unknown;
}): SpacePackageSettings {
  return {
    modelId: row.modelId,
    generationConfig: row.generationConfig,
    proxyId: row.proxyId,
    runSize: row.runSize,
    blockUserConnections: row.blockUserConnections === true,
    ...readInputSettings(row.inputSettings),
  };
}

/** The organization's level of a package, `null` when it holds no row. */
export async function readOrgLayer(
  executor: DbOrTx,
  orgId: string,
  packageId: string,
): Promise<OrgPackageSettings | null> {
  const [row] = await executor
    .select()
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
    .limit(1);
  return row ? orgLayerOf(row) : null;
}

/** {@link readPackageSettingLayers} with an absent row read as the level's defaults: what an editor shows. */
export async function readSettingLevels(
  scope: SpaceScope,
  packageId: string,
): Promise<{ space: SpacePackageSettings; organization: OrgPackageSettings }> {
  const { space, organization } = await readPackageSettingLayers(scope, packageId);
  return {
    space: space ?? { ...emptyOrgSettings(), locked: [] },
    organization: organization ?? emptyOrgSettings(),
  };
}

/** The settings a package runs with in the space; another organization's package yields defaults. */
export async function getPackageSettingsInForce(
  scope: SpaceScope,
  packageId: string,
): Promise<PackageSettingsInForce> {
  const { space, organization } = await readPackageSettingLayers(scope, packageId);
  return resolvePackageSettings(space, organization);
}
