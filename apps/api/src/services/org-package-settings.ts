// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings (`org_package_settings`), resolved against a
 * space's own in `package-settings.ts`. One row, one fact: a write leaving every default deletes it.
 * Also the spaces that override it with their own value ({@link listSettingOverrides}), and their
 * return to it ({@link resetSpaceSettings}).
 */

import { and, eq, inArray, sql } from "drizzle-orm";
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
 * With `values`, `assertLocks` holds the new values against the input settings of every space of
 * the organization locking a field, read in the write's transaction (unlocked, as the space doors
 * read the organization's values); a throw writes nothing.
 */
export async function updateOrgPackageSettings(
  orgId: string,
  packageId: string,
  patch: OrgSettingsPatch,
  assertLocks?: (spaces: InputSettings[], values: Record<string, unknown>) => void,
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
    if (values !== undefined && assertLocks) {
      const locking = await tx
        .select({ inputSettings: spacePackages.inputSettings })
        .from(spacePackages)
        .where(
          and(
            placementRowsWhere(orgId, packageId),
            sql`${spacePackages.inputSettings}->'locked' <> '[]'::jsonb`,
          ),
        );
      assertLocks(
        locking.map((row) => readInputSettings(row.inputSettings)),
        after.values,
      );
    }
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

/** A space the caller sees the package in, and whether it configures the package's type there. */
export interface VisibleSpace {
  id: string;
  name: string;
  canReset: boolean;
}

/** A space keeping its own value of a setting, and that value as stored. */
interface SpaceOverride extends VisibleSpace {
  value: unknown;
}

/** Per setting, the spaces that set their own value; generation settings follow the model. */
interface SettingOverrides {
  model: SpaceOverride[];
  proxy: SpaceOverride[];
  runSize: SpaceOverride[];
  blockUserConnections: SpaceOverride[];
  /** Per input field, only fields some space sets. */
  values: Record<string, SpaceOverride[]>;
}

type OwnRow = Pick<
  typeof spacePackages.$inferSelect,
  "modelId" | "proxyId" | "runSize" | "blockUserConnections"
>;

/**
 * Each column setting: the space's own value (`undefined` when it inherits, as
 * `resolvePackageSettings` reads it: `!= null`, an empty string still names a level), and the
 * columns returning it to the organization's. The model takes its generation settings with it.
 */
const COLUMN_SETTINGS = {
  model: {
    own: (row: OwnRow) => row.modelId ?? undefined,
    inherit: { modelId: null, generationConfig: null },
  },
  proxy: { own: (row: OwnRow) => row.proxyId ?? undefined, inherit: { proxyId: null } },
  runSize: { own: (row: OwnRow) => row.runSize ?? undefined, inherit: { runSize: null } },
  blockUserConnections: {
    own: (row: OwnRow) => (row.blockUserConnections ? true : undefined),
    inherit: { blockUserConnections: false },
  },
} as const;

type ColumnSetting = keyof typeof COLUMN_SETTINGS;

/** The package's placement rows in the organization, or in `spaceIds` of it; `spaces` is never locked. */
function placementRowsWhere(orgId: string, packageId: string, spaceIds?: readonly string[]) {
  return and(
    eq(spacePackages.packageId, packageId),
    inArray(
      spacePackages.spaceId,
      db
        .select({ id: spaces.id })
        .from(spaces)
        .where(
          and(eq(spaces.orgId, orgId), spaceIds ? inArray(spaces.id, [...spaceIds]) : undefined),
        ),
    ),
  );
}

/**
 * The spaces among `visible` whose own row sets a setting, with their value (a row counts whether
 * or not the package is enabled there), ordered by name. Only `visible` is queried: the caller's
 * sight is decided before, never widened here.
 */
export async function listSettingOverrides(
  orgId: string,
  packageId: string,
  visible: readonly VisibleSpace[],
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
    .where(
      placementRowsWhere(
        orgId,
        packageId,
        visible.map((space) => space.id),
      ),
    );
  const byId = new Map(rows.map((row) => [row.spaceId, row]));
  const ordered = [...visible].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  for (const space of ordered) {
    const row = byId.get(space.id);
    if (!row) continue;
    for (const setting of Object.keys(COLUMN_SETTINGS) as ColumnSetting[]) {
      const value = COLUMN_SETTINGS[setting].own(row);
      if (value !== undefined) overrides[setting].push({ ...space, value });
    }
    for (const [field, value] of Object.entries(readInputSettings(row.inputSettings).values)) {
      (overrides.values[field] ??= []).push({ ...space, value });
    }
  }
  return overrides;
}

/** What {@link resetSpaceSettings} returns to the organization's: a column setting, or one input value. */
export type ResetTarget = { setting: ColumnSetting } | { setting: "value"; field: string };

/** A space's input document, as `PUT …/input-settings` writes it. */
type InputSettings = ReturnType<typeof readInputSettings>;

/**
 * Return each of `spaceIds` to the organization's value of `target`, in one transaction: the
 * `packages` row FOR SHARE, then the spaces' placement rows FOR UPDATE in space id order (steps 1
 * and 7 of `oauth-clients.ts`'s lock order). A space keeping no value of its own is left as is.
 * `assertInputs` holds a space's input document after its value is removed to the input-settings
 * door's rule; a throw rolls every space back. The spaces written, with their locks.
 */
export async function resetSpaceSettings(
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
  target: ResetTarget,
  assertInputs: (settings: InputSettings) => void,
): Promise<{ spaceId: string; locked: string[] }[]> {
  return db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    const rows = await tx
      .select()
      .from(spacePackages)
      .where(placementRowsWhere(orgId, packageId, spaceIds))
      .orderBy(spacePackages.spaceId)
      .for("update");
    const written: { spaceId: string; locked: string[] }[] = [];
    for (const row of rows) {
      const inputs = readInputSettings(row.inputSettings);
      let set: Partial<typeof spacePackages.$inferInsert>;
      if (target.setting === "value") {
        if (!Object.hasOwn(inputs.values, target.field)) continue;
        const values = Object.fromEntries(
          Object.entries(inputs.values).filter(([field]) => field !== target.field),
        );
        assertInputs({ values, locked: inputs.locked });
        set = { inputSettings: { values, locked: inputs.locked } };
      } else {
        const { own, inherit } = COLUMN_SETTINGS[target.setting];
        if (own(row) === undefined) continue;
        set = inherit;
      }
      await tx
        .update(spacePackages)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(spacePackages.spaceId, row.spaceId), eq(spacePackages.packageId, packageId)));
      written.push({ spaceId: row.spaceId, locked: inputs.locked });
    }
    return written;
  });
}
