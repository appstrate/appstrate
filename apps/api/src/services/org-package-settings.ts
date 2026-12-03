// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's own settings for a package (`org_package_settings`): the
 * row every space inherits. How it combines with a space's row is
 * `package-settings.ts`; this file reads and writes the row alone. No
 * permission logic — the route that calls it owns that.
 */

import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, packages, spacePackages, spaces } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { notFound, parseBody } from "../lib/errors.ts";
import { inputSettingsSchema } from "../lib/jsonb-schemas.ts";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { normalizePackageSettings, type PackageSettingValues } from "./package-settings.ts";

/** The organization's own settings for a package, or defaults when it has none. */
export async function getOrgPackageSettings(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
): Promise<PackageSettingValues> {
  const [row] = await executor
    .select()
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
    .limit(1);
  return normalizePackageSettings(row);
}

/** What a write of the organization's row sets: `undefined` leaves a setting as stored, `null` clears a nullable one. */
interface OrgPackageSettingsChanges {
  inputSettings?: { values: Record<string, unknown>; locked: string[] };
  modelId?: string | null;
  generationConfig?: ModelGenerationSettings | null;
  proxyId?: string | null;
  blockUserConnections?: boolean;
}

/** A package the organization may configure: its own or one shipped with the deployment. */
const configurablePackage = (orgId: string, packageId: string) =>
  and(eq(packages.id, packageId), orgOrSystemFilter(orgId), notEphemeralFilter());

/**
 * Upsert the organization's row for a package, in the caller's transaction. The `packages` row
 * is locked `FOR UPDATE` first (404 unless {@link configurablePackage}): writes of the same
 * package's settings serialize, and the package cannot be deleted in between. `decide` gets the
 * row as stored once the lock is held and returns the changes, so a member the write does not
 * name is never written back from an earlier read. Returns the row as it was.
 */
export async function updateOrgPackageSettings(
  tx: Tx,
  orgId: string,
  packageId: string,
  decide: (before: PackageSettingValues) => OrgPackageSettingsChanges,
): Promise<PackageSettingValues> {
  const [pkg] = await tx
    .select({ id: packages.id })
    .from(packages)
    .where(configurablePackage(orgId, packageId))
    .limit(1)
    .for("update");
  if (!pkg) throw notFound(`Package '${packageId}' not found in this organization`);
  const before = await getOrgPackageSettings(orgId, packageId, tx);
  const changes = decide(before);
  // The column's byte cap is enforced here, the one write path, not in a route schema.
  const inputSettings =
    changes.inputSettings &&
    parseBody(inputSettingsSchema, changes.inputSettings, "input_settings");
  // drizzle skips an `undefined` member in both `values` (column default) and `set`.
  const row = { ...changes, inputSettings, updatedAt: new Date() };
  await tx
    .insert(orgPackageSettings)
    .values({ orgId, packageId, ...row })
    .onConflictDoUpdate({
      target: [orgPackageSettings.orgId, orgPackageSettings.packageId],
      set: row,
    });
  return before;
}

/** A package the organization may configure, or `null`. */
export async function findOrgSettingsPackage(orgId: string, packageId: string) {
  const [pkg] = await db
    .select({ id: packages.id, type: packages.type, source: packages.source })
    .from(packages)
    .where(configurablePackage(orgId, packageId))
    .limit(1);
  return pkg ?? null;
}

/** What one space sets by itself; each member is absent when the space inherits it. */
export interface SpaceOverride {
  spaceId: string;
  modelId?: string;
  generationConfig?: ModelGenerationSettings;
  proxyId?: string;
  /** The space's own input values. */
  values?: Record<string, unknown>;
  /** The space's own locks, those the organization already holds left out. */
  locked?: string[];
  blockUserConnections?: true;
}

/**
 * The spaces among `spaceIds` whose own `space_packages` row sets a value of its own (even one
 * equal to the organization's), one entry each; a lock the organization already holds is left
 * out. `spaceIds` is the caller's readable set: this function judges nothing about who may see
 * which space.
 */
export async function listSpaceOverrides(
  orgId: string,
  packageId: string,
  org: PackageSettingValues,
  spaceIds: readonly string[],
): Promise<SpaceOverride[]> {
  if (spaceIds.length === 0) return [];
  const rows = await db
    .select({
      spaceId: spacePackages.spaceId,
      modelId: spacePackages.modelId,
      generationConfig: spacePackages.generationConfig,
      proxyId: spacePackages.proxyId,
      inputSettings: spacePackages.inputSettings,
      blockUserConnections: spacePackages.blockUserConnections,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(
      and(
        eq(spacePackages.packageId, packageId),
        eq(spaces.orgId, orgId),
        inArray(spacePackages.spaceId, [...spaceIds]),
      ),
    )
    .orderBy(asc(spacePackages.spaceId));

  const orgLocked = new Set(org.locked);
  const overrides: SpaceOverride[] = [];
  for (const row of rows) {
    const own = normalizePackageSettings(row);
    const locked = own.locked.filter((field) => !orgLocked.has(field));
    const override: SpaceOverride = {
      spaceId: row.spaceId,
      ...(own.modelId !== null ? { modelId: own.modelId } : {}),
      ...(own.generationConfig !== null ? { generationConfig: own.generationConfig } : {}),
      ...(own.proxyId !== null ? { proxyId: own.proxyId } : {}),
      ...(Object.keys(own.values).length > 0 ? { values: own.values } : {}),
      ...(locked.length > 0 ? { locked } : {}),
      ...(own.blockUserConnections ? { blockUserConnections: true as const } : {}),
    };
    if (Object.keys(override).length > 1) overrides.push(override);
  }
  return overrides;
}
