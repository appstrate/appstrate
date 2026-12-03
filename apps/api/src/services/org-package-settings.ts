// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's own settings for a package (`org_package_settings`): the
 * row every space inherits. How it combines with a space's row is
 * `package-settings.ts`; this file reads and writes the row alone. No
 * permission logic — the route that calls it owns that.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { parseBody } from "../lib/errors.ts";
import { inputSettingsSchema } from "../lib/jsonb-schemas.ts";
import type { Tx } from "../lib/db-helpers.ts";
import type { OrgScope } from "../lib/scope.ts";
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
