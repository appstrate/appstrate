// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's own settings for a package (`org_package_settings`): the
 * row every space inherits. How it combines with a space's row is
 * `package-settings.ts`; this file reads and writes the row alone. No
 * permission logic — the route that calls it owns that.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, packages } from "@appstrate/db/schema";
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

/**
 * What a write of the organization's row sets: `undefined` leaves a setting as stored, `null`
 * clears a nullable one. `inputValues` replaces the organization's input values whole.
 */
interface OrgPackageSettingsChanges {
  inputValues?: Record<string, unknown>;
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
 * package's settings serialize, and the package cannot be deleted in between. Returns the row as
 * it was before the write.
 */
export async function updateOrgPackageSettings(
  tx: Tx,
  orgId: string,
  packageId: string,
  changes: OrgPackageSettingsChanges,
): Promise<PackageSettingValues> {
  const [pkg] = await tx
    .select({ id: packages.id })
    .from(packages)
    .where(configurablePackage(orgId, packageId))
    .limit(1)
    .for("update");
  if (!pkg) throw notFound(`Package '${packageId}' not found in this organization`);
  const before = await getOrgPackageSettings(orgId, packageId, tx);
  const { inputValues, ...columns } = changes;
  // The organization holds default values and no locks; the column's shape is the one it shares
  // with `space_packages`. Its byte cap is enforced here, the one write path.
  const inputSettings =
    inputValues &&
    parseBody(inputSettingsSchema, { values: inputValues, locked: [] }, "input_settings");
  // drizzle skips an `undefined` member in both `values` (column default) and `set`.
  const row = { ...columns, inputSettings, updatedAt: new Date() };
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
