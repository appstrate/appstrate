// SPDX-License-Identifier: Apache-2.0

/**
 * "How does this package run in this space?" — THE definition of the effective
 * settings, stated twice and nowhere else: once as a pure function for the
 * callers that already hold the rows, once as SQL for the queries that project
 * it. Two levels carry the settings (`packageSettingColumns`): the space's own
 * `space_packages` row and the organization's `org_package_settings` row, which
 * every space inherits. A missing row at either level contributes nothing.
 *
 *   modelId              = the space's, when set; else the organization's
 *   generationConfig     = from the layer that NAMES the model: the space's when it sets
 *                          `modelId` or its own `generationConfig`, else the organization's
 *   proxyId              = the space's, when set (`"none"` is a value and wins); else the organization's
 *   input values         = per field, the space's over the organization's, EXCEPT a field the
 *                          organization locks: it keeps the organization's value (the space's
 *                          entry is ignored, and with no organization value the field has none)
 *   locked               = both levels' locks, organization's first, deduped
 *   blockUserConnections = organization OR space: a space adds the restriction, never lifts it
 *
 * The third stage of model and proxy resolution (the organization's default
 * pointer on `organizations`, then the system default) is NOT here: it stays
 * in `resolveModel` / `resolveProxy`.
 *
 * The two forms are twins, not two rules: a table-driven test
 * (`package-settings-parity.test.ts`) walks every cell and asserts they answer
 * the same.
 */

import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { orgPackageSettings, spacePackages, spaces } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { asRecord } from "@appstrate/core/safe-json";

/** One level's settings, normalized: nothing stored reads as null, empty, unlocked, unblocked. */
export interface PackageSettingValues {
  modelId: string | null;
  generationConfig: ModelGenerationSettings | null;
  proxyId: string | null;
  /** Editor-set defaults for the agent's input fields — layer 2 of the input resolution. */
  values: Record<string, unknown>;
  /** Input fields no caller may set at launch. */
  locked: string[];
  blockUserConnections: boolean;
}

/** A row of either level, as its columns hold it (`packageSettingColumns`). */
export type StoredPackageSettings = Pick<
  typeof spacePackages.$inferSelect,
  "modelId" | "generationConfig" | "proxyId" | "inputSettings" | "blockUserConnections"
>;

/** The effective settings, with what a UI needs to say "inherited from the organization". */
export interface PackageSettingsResolution extends PackageSettingValues {
  /** The organization's own settings. */
  org: PackageSettingValues;
  /** The space's own settings — what an editing screen of the space shows and writes. */
  own: PackageSettingValues;
  /** What the effective value takes from the organization (a value it has, that the space does not override). */
  fromOrg: {
    model: boolean;
    generation: boolean;
    proxy: boolean;
    /** Input fields whose effective value is the organization's. */
    values: string[];
    /** The organization's locks. */
    locked: string[];
    block: boolean;
  };
}

/** JSONB read: narrow each member rather than trusting the column's declared `$type`. */
export function normalizePackageSettings(
  row: StoredPackageSettings | null | undefined,
): PackageSettingValues {
  const stored = row?.inputSettings;
  return {
    modelId: row?.modelId ?? null,
    generationConfig: row?.generationConfig ?? null,
    proxyId: row?.proxyId ?? null,
    values: asRecord(stored?.values),
    locked: Array.isArray(stored?.locked) ? stored.locked : [],
    blockUserConnections: row?.blockUserConnections === true,
  };
}

/** The input-values clause of the rule, for a caller holding the two layers' documents. */
export function effectiveInputValues(
  org: Pick<PackageSettingValues, "values" | "locked">,
  own: Pick<PackageSettingValues, "values">,
): Record<string, unknown> {
  const orgLocked = new Set(org.locked);
  const spaceValues = Object.fromEntries(
    Object.entries(own.values).filter(([field]) => !orgLocked.has(field)),
  );
  return { ...org.values, ...spaceValues };
}

/** The rule, in memory. A level with no row is `null` or `undefined`. */
export function effectivePackageSettings(
  orgRow: StoredPackageSettings | null | undefined,
  spaceRow: StoredPackageSettings | null | undefined,
): PackageSettingsResolution {
  const org = normalizePackageSettings(orgRow);
  const own = normalizePackageSettings(spaceRow);
  const orgLocked = new Set(org.locked);
  const spaceNamesModel = own.modelId !== null || own.generationConfig !== null;

  return {
    modelId: own.modelId ?? org.modelId,
    generationConfig: spaceNamesModel ? own.generationConfig : org.generationConfig,
    proxyId: own.proxyId ?? org.proxyId,
    values: effectiveInputValues(org, own),
    locked: [...new Set([...org.locked, ...own.locked])],
    blockUserConnections: org.blockUserConnections || own.blockUserConnections,
    org,
    own,
    fromOrg: {
      model: own.modelId === null && org.modelId !== null,
      generation: !spaceNamesModel && org.generationConfig !== null,
      proxy: own.proxyId === null && org.proxyId !== null,
      values: Object.keys(org.values).filter(
        (field) => orgLocked.has(field) || !Object.hasOwn(own.values, field),
      ),
      locked: [...orgLocked],
      block: org.blockUserConnections,
    },
  };
}

/**
 * The ON clause of the organization's settings row: `(this package, THIS
 * organization)`. `orgId` may be a column when each left row names its own
 * organization (a schedule's). Beside {@link placementRowJoin}
 * (`services/package-placement.ts`) for the space's row.
 */
export function orgSettingsJoin(packageIdColumn: AnyPgColumn, orgId: string | AnyPgColumn) {
  return and(
    eq(orgPackageSettings.packageId, packageIdColumn),
    eq(orgPackageSettings.orgId, orgId),
  );
}

/**
 * The rule's `modelId`, in SQL. Expects a LEFT JOIN of `spacePackages`
 * (`placementRowJoin`) and of `orgPackageSettings` ({@link orgSettingsJoin}).
 * NULL when neither names one: a caller adds its own fallbacks (a schedule's
 * override before it, the organization's default pointer after).
 */
export function effectiveModelIdSql() {
  return sql<string | null>`COALESCE(${spacePackages.modelId}, ${orgPackageSettings.modelId})`;
}

/** The organization's half of {@link userConnectionsBlocked}: its `org_package_settings` row blocks. */
export function orgBlocksUserConnections(spaceId: string, integrationId: SQLWrapper | string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orgPackageSettings}
    WHERE ${orgPackageSettings.packageId} = ${integrationId}
    AND ${orgPackageSettings.orgId} = (SELECT ${spaces.orgId} FROM ${spaces} WHERE ${spaces.id} = ${spaceId})
    AND ${orgPackageSettings.blockUserConnections})`;
}

/**
 * The rule's `blockUserConnections`, in SQL: the space's own `space_packages`
 * row OR the organization's `org_package_settings` row blocks members'
 * connections to the integration. Self-contained (correlated subqueries), so
 * it needs no join.
 */
export function userConnectionsBlocked(spaceId: string, integrationId: SQLWrapper | string): SQL {
  return sql`(EXISTS (SELECT 1 FROM ${spacePackages}
    WHERE ${spacePackages.spaceId} = ${spaceId} AND ${spacePackages.packageId} = ${integrationId}
    AND ${spacePackages.blockUserConnections})
    OR ${orgBlocksUserConnections(spaceId, integrationId)})`;
}
