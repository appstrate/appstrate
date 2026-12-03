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
import { parseBody } from "../lib/errors.ts";
import { inputSettingsSchema } from "../lib/jsonb-schemas.ts";
import type { Tx } from "../lib/db-helpers.ts";
import type { OrgScope } from "../lib/scope.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { loadPlaceablePackage } from "./space-packages.ts";
import { normalizePackageSettings, type PackageSettingValues } from "./package-settings.ts";

/** The organization's own settings for a package, or defaults when it has none. */
export async function getOrgPackageSettings(
  orgId: string,
  packageId: string,
): Promise<PackageSettingValues> {
  const [row] = await db
    .select()
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
    .limit(1);
  return normalizePackageSettings(row);
}

/**
 * Upsert the organization's row for a package. Same partial-update meaning as
 * `updateSpacePackage`: `undefined` leaves a setting as stored, `null` clears a
 * nullable one. 404 unless the package belongs to the organization or ships with
 * the deployment. `tx` joins the caller's transaction instead of opening one.
 */
export async function updateOrgPackageSettings(
  orgId: string,
  packageId: string,
  updates: {
    inputSettings?: { values: Record<string, unknown>; locked: string[] };
    modelId?: string | null;
    generationConfig?: ModelGenerationSettings | null;
    proxyId?: string | null;
    blockUserConnections?: boolean;
  },
  opts?: { tx?: Tx },
): Promise<void> {
  // The column's byte cap is enforced here, the one write path, not in a route schema.
  const inputSettings =
    updates.inputSettings === undefined
      ? undefined
      : parseBody(inputSettingsSchema, updates.inputSettings, "input_settings");
  const changes = {
    ...(inputSettings !== undefined ? { inputSettings } : {}),
    ...(updates.modelId !== undefined ? { modelId: updates.modelId } : {}),
    ...(updates.generationConfig !== undefined
      ? { generationConfig: updates.generationConfig }
      : {}),
    ...(updates.proxyId !== undefined ? { proxyId: updates.proxyId } : {}),
    ...(updates.blockUserConnections !== undefined
      ? { blockUserConnections: updates.blockUserConnections }
      : {}),
  };

  const work = async (tx: Tx) => {
    const scope: OrgScope = { orgId };
    // `FOR SHARE`: a concurrent package deletion cannot slip between the check and the write.
    await loadPlaceablePackage(tx, scope, packageId);
    await tx
      .insert(orgPackageSettings)
      .values({ orgId, packageId, ...changes, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [orgPackageSettings.orgId, orgPackageSettings.packageId],
        set: { ...changes, updatedAt: new Date() },
      });
  };
  return opts?.tx ? work(opts.tx) : db.transaction(work);
}

/** A package the organization may configure: its own or one shipped with the deployment. `null` otherwise. */
export async function findOrgSettingsPackage(orgId: string, packageId: string) {
  const [pkg] = await db
    .select({ id: packages.id, type: packages.type, source: packages.source })
    .from(packages)
    .where(and(eq(packages.id, packageId), orgOrSystemFilter(orgId), notEphemeralFilter()))
    .limit(1);
  return pkg ?? null;
}

/** What one space sets by itself; each member is absent when the space inherits it. */
export interface SpaceOverride {
  spaceId: string;
  modelId?: string;
  generationConfig?: ModelGenerationSettings;
  proxyId?: string;
  /** The space's own input values, those the organization locks left out (they never take effect). */
  values?: Record<string, unknown>;
  /** The space's own locks, those the organization already holds left out. */
  locked?: string[];
  blockUserConnections?: true;
}

/**
 * The spaces among `spaceIds` whose own `space_packages` row sets something the organization's
 * settings do not already say, one entry each. `spaceIds` is the caller's readable set: this
 * function judges nothing about who may see which space.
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
    const values = Object.fromEntries(
      Object.entries(own.values).filter(([field]) => !orgLocked.has(field)),
    );
    const locked = own.locked.filter((field) => !orgLocked.has(field));
    const override: SpaceOverride = {
      spaceId: row.spaceId,
      ...(own.modelId !== null ? { modelId: own.modelId } : {}),
      ...(own.generationConfig !== null ? { generationConfig: own.generationConfig } : {}),
      ...(own.proxyId !== null ? { proxyId: own.proxyId } : {}),
      ...(Object.keys(values).length > 0 ? { values } : {}),
      ...(locked.length > 0 ? { locked } : {}),
      ...(own.blockUserConnections ? { blockUserConnections: true as const } : {}),
    };
    if (Object.keys(override).length > 1) overrides.push(override);
  }
  return overrides;
}
