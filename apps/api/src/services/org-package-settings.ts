// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings (`org_package_settings`), resolved against a
 * space's own in `package-settings.ts`. One row, one fact: a write leaving every default deletes it.
 * Also the spaces that override it with their own value ({@link listSettingOverrides}).
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, spacePackages, spaces, type RunSize } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { parseBody } from "../lib/errors.ts";
import { orgInputValuesSchema } from "../lib/jsonb-schemas.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";
import {
  emptyOrgSettings,
  ORG_SETTINGS_FIELDS,
  orgLayerOf,
  readInputSettings,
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
 * Merge `patch` into the organization's level under the `packages` row (`FOR SHARE`, step 1 of
 * `oauth-clients.ts`'s lock order), then the settings row. Both states, equal if nothing was written.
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

/** A space as {@link listSettingOverrides} names it. */
export interface NamedSpace {
  id: string;
  name: string;
}

/** Per setting, the spaces that set their own value; generation settings follow the model. */
interface SettingOverrides {
  model: NamedSpace[];
  proxy: NamedSpace[];
  runSize: NamedSpace[];
  blockUserConnections: NamedSpace[];
  /** Per input field, only fields some space sets. */
  values: Record<string, NamedSpace[]>;
}

/**
 * The spaces among `visible` whose own row sets a setting (as `resolvePackageSettings` reads it:
 * a row counts whether or not the package is enabled there), ordered by name. Only `visible` is
 * queried: the caller's sight is decided before, never widened here.
 */
export async function listSettingOverrides(
  orgId: string,
  packageId: string,
  visible: readonly NamedSpace[],
): Promise<SettingOverrides> {
  const overrides: SettingOverrides = {
    model: [],
    proxy: [],
    runSize: [],
    blockUserConnections: [],
    values: {},
  };
  if (visible.length === 0) return overrides;
  const rows = await db
    .select({
      spaceId: spacePackages.spaceId,
      modelId: spacePackages.modelId,
      proxyId: spacePackages.proxyId,
      runSize: spacePackages.runSize,
      blockUserConnections: spacePackages.blockUserConnections,
      inputSettings: spacePackages.inputSettings,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(
      and(
        eq(spaces.orgId, orgId),
        eq(spacePackages.packageId, packageId),
        inArray(
          spacePackages.spaceId,
          visible.map((space) => space.id),
        ),
      ),
    );
  const byId = new Map(rows.map((row) => [row.spaceId, row]));
  const ordered = [...visible].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  for (const { id, name } of ordered) {
    const row = byId.get(id);
    if (!row) continue;
    const space = { id, name };
    // `!= null`, as the rule's IS NOT NULL: an empty string still names a level.
    if (row.modelId != null) overrides.model.push(space);
    if (row.proxyId != null) overrides.proxy.push(space);
    if (row.runSize != null) overrides.runSize.push(space);
    if (row.blockUserConnections) overrides.blockUserConnections.push(space);
    for (const field of Object.keys(readInputSettings(row.inputSettings).values)) {
      (overrides.values[field] ??= []).push(space);
    }
  }
  return overrides;
}
