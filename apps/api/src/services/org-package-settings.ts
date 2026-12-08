// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings (`org_package_settings`): read and written
 * here, resolved against a space's own in `package-settings.ts`. Writing never touches a space's
 * row. One row, one fact: a write leaving every field at its default deletes the row.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, type RunSize } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { parseBody } from "../lib/errors.ts";
import { orgInputValuesSchema } from "../lib/jsonb-schemas.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";
import {
  emptyOrgSettings,
  ORG_SETTINGS_FIELDS,
  orgLayerOf,
  type OrgPackageSettings,
} from "./package-settings.ts";
import { lockPlaceablePackage } from "./space-packages.ts";
import { assertRunSizeAllowed } from "./run-limits.ts";

/** A merge-patch of the organization's level: an absent field is left as stored. */
export interface OrgSettingsPatch {
  modelId?: string | null;
  /** Of the stored settings, applied to the locked row (`generationForModelPatch`). */
  generationConfig?: (
    stored: ModelGenerationSettings | null,
  ) => ModelGenerationSettings | null | undefined;
  proxyId?: string | null;
  runSize?: RunSize | null;
  blockUserConnections?: boolean;
  values?: Record<string, unknown>;
}

/** The organization's level of the package's settings; its defaults when it holds no row. */
export async function readOrgPackageSettings(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
  lock?: "update",
): Promise<OrgPackageSettings> {
  const query = executor
    .select()
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
    .limit(1);
  const [row] = await (lock ? query.for(lock) : query);
  return row ? orgLayerOf(row) : emptyOrgSettings();
}

/**
 * Merge `patch` into the organization's level, under the `packages` row (`FOR SHARE`, step 1 of
 * the lock order in `oauth-clients.ts`) then the settings row. Returns both states; equal when
 * the patch changed nothing, in which case nothing was written.
 */
export async function updateOrgPackageSettings(
  orgId: string,
  packageId: string,
  patch: OrgSettingsPatch,
): Promise<{ before: OrgPackageSettings; after: OrgPackageSettings }> {
  // The operator ceiling binds every door; null clears the size and is always allowed.
  if (patch.runSize) assertRunSizeAllowed(patch.runSize);
  const values =
    patch.values === undefined
      ? undefined
      : parseBody(orgInputValuesSchema, patch.values, "values");

  return db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    // `FOR UPDATE` locks no absent row: a first write inserts it, so concurrent writers queue on it.
    await tx.insert(orgPackageSettings).values({ orgId, packageId }).onConflictDoNothing();
    const before = await readOrgPackageSettings(orgId, packageId, tx, "update");
    const generationConfig = patch.generationConfig?.(before.generationConfig);
    const defined = Object.fromEntries(
      Object.entries({ ...patch, values, generationConfig }).filter(([, v]) => v !== undefined),
    ) as Partial<OrgPackageSettings>;
    const after: OrgPackageSettings = { ...before, ...defined };
    const where = and(
      eq(orgPackageSettings.orgId, orgId),
      eq(orgPackageSettings.packageId, packageId),
    );
    // One row, one fact: a level at every default holds no row, the one inserted above included.
    if (Bun.deepEquals(after, emptyOrgSettings())) {
      await tx.delete(orgPackageSettings).where(where);
      return { before, after };
    }
    if (Bun.deepEquals(before, after)) return { before, after };
    const columns = Object.fromEntries(
      Object.entries(ORG_SETTINGS_FIELDS).map(([column, field]) => [column, after[field]]),
    );
    await tx
      .update(orgPackageSettings)
      .set({ ...columns, updatedAt: new Date() })
      .where(where);
    return { before, after };
  });
}
