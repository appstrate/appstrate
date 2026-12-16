// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings (`org_package_settings`), resolved against a
 * space's own in `package-settings.ts`. Also the spaces that override it with their own value
 * ({@link listSettingOverrides}), and their return to it ({@link resetSpaceSettings}).
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  orgPackageSettings,
  spacePackages,
  spaces,
  type RunSize,
  type ToolAdmission,
} from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { ApiError, parseBody } from "../lib/errors.ts";
import { inputValuesSchema } from "../lib/jsonb-schemas.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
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
  /** Of the stored values, applied to the locked row: the route's merge, held to the input schema. */
  values?: (stored: Record<string, unknown>) => Record<string, unknown>;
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

  return db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    const { generationConfig, values, ...columns } = patch;
    const merged = async () => {
      const before = await readOrgPackageSettings(orgId, packageId, tx, "update");
      const defined = Object.fromEntries(
        Object.entries({
          ...columns,
          generationConfig: generationConfig?.(before.generationConfig),
          values: values && parseBody(inputValuesSchema, values(before.values), "values"),
        }).filter(([, v]) => v !== undefined),
      ) as Partial<OrgPackageSettings>;
      return { before, after: { ...before, ...defined } };
    };
    let state = await merged();
    if (Bun.deepEquals(state.before, state.after)) return state;
    // `FOR UPDATE` locks no absent row: a first write inserts it, and a writer that did not insert
    // it (a row already there, or a concurrent first write it queued on) merges again under its lock.
    const [created] = await tx
      .insert(orgPackageSettings)
      .values({ orgId, packageId })
      .onConflictDoNothing()
      .returning({ orgId: orgPackageSettings.orgId });
    if (!created) state = await merged();
    if (Bun.deepEquals(state.before, state.after)) return state;
    const { after } = state;
    await tx
      .update(orgPackageSettings)
      .set({
        ...Object.fromEntries(
          Object.entries(ORG_SETTINGS_FIELDS).map(([column, field]) => [column, after[field]]),
        ),
        updatedAt: new Date(),
      })
      .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)));
    return state;
  });
}

/** The organization's rule for an integration's tools nobody decided on yet; `review` when unset. */
export async function readToolAdmission(
  orgId: string,
  packageId: string,
  executor: DbOrTx = db,
): Promise<ToolAdmission> {
  const [row] = await executor
    .select({ toolAdmission: orgPackageSettings.toolAdmission })
    .from(orgPackageSettings)
    .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
    .limit(1);
  return row?.toolAdmission ?? "review";
}

/**
 * Sets the rule under the `packages` row (`FOR SHARE`, as {@link updateOrgPackageSettings}); answers
 * the rule it replaced. It decides only listings recorded from then on.
 */
export async function setToolAdmission(
  orgId: string,
  packageId: string,
  admission: ToolAdmission,
): Promise<ToolAdmission> {
  return db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    const [before] = await tx
      .select({ toolAdmission: orgPackageSettings.toolAdmission })
      .from(orgPackageSettings)
      .where(and(eq(orgPackageSettings.orgId, orgId), eq(orgPackageSettings.packageId, packageId)))
      .for("update");
    await tx
      .insert(orgPackageSettings)
      .values({ orgId, packageId, toolAdmission: admission })
      .onConflictDoUpdate({
        target: [orgPackageSettings.orgId, orgPackageSettings.packageId],
        set: { toolAdmission: admission, updatedAt: new Date() },
      });
    return before?.toolAdmission ?? "review";
  });
}

/** A space the caller sees the package in, and whether it configures the package's type there. */
export interface VisibleSpace {
  id: string;
  name: string;
  canReset: boolean;
}

/** The order overrides are listed in: by space name (shown, so locale order), then id. */
function byName(a: VisibleSpace, b: VisibleSpace): number {
  return a.name.localeCompare(b.name) || codeUnitOrder(a.id, b.id);
}

/** The spaces of `seen` holding a row of `own`, by name, each with `value(row)`: a view's `overrides`. */
export function overridesAmong<R extends { spaceId: string }, V>(
  seen: readonly VisibleSpace[],
  own: readonly R[],
  value: (row: R) => V,
): { id: string; name: string; value: V; can_reset: boolean }[] {
  const bySpace = new Map(own.map((row) => [row.spaceId, row]));
  return [...seen].sort(byName).flatMap((space) => {
    const row = bySpace.get(space.id);
    return row
      ? [{ id: space.id, name: space.name, value: value(row), can_reset: space.canReset }]
      : [];
  });
}

/** A space keeping its own value of a setting, and that value as stored. */
interface SpaceOverride extends VisibleSpace {
  value: unknown;
}

/** An input value a space keeps; one the space locks is not reset from here (`canReset` false). */
interface ValueOverride extends SpaceOverride {
  locked: boolean;
}

/** Per setting, the spaces that set their own value; generation settings follow the model. */
interface SettingOverrides {
  model: SpaceOverride[];
  proxy: SpaceOverride[];
  runSize: SpaceOverride[];
  blockUserConnections: SpaceOverride[];
  /** Per input field, only fields some space sets. */
  values: Record<string, ValueOverride[]>;
}

type OwnRow = Pick<
  typeof spacePackages.$inferSelect,
  "modelId" | "generationConfig" | "proxyId" | "runSize" | "blockUserConnections"
>;

/**
 * Each column setting: the space's own value (`undefined` when it inherits, as
 * `resolvePackageSettings` reads it: `!= null`, an empty string still names a level), and the
 * columns returning it to the organization's. The model takes its generation settings with it:
 * a space naming none keeps its own (`null`, the default model) while the organization names none.
 */
const COLUMN_SETTINGS = {
  model: {
    own: (row: OwnRow, orgModelId: string | null) =>
      row.modelId ?? (orgModelId == null && row.generationConfig != null ? null : undefined),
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

/** The package's placement rows in `spaceIds` of the organization; `spaces` is never locked. */
function placementRowsWhere(orgId: string, packageId: string, spaceIds: readonly string[]) {
  return and(
    eq(spacePackages.packageId, packageId),
    inArray(
      spacePackages.spaceId,
      db
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.orgId, orgId), inArray(spaces.id, [...spaceIds]))),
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
  orgModelId: string | null,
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
      generationConfig: spacePackages.generationConfig,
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
  const ordered = [...visible].sort(byName);
  for (const space of ordered) {
    const row = byId.get(space.id);
    if (!row) continue;
    for (const setting of Object.keys(COLUMN_SETTINGS) as ColumnSetting[]) {
      const value = COLUMN_SETTINGS[setting].own(row, orgModelId);
      if (value !== undefined) overrides[setting].push({ ...space, value });
    }
    const inputs = readInputSettings(row.inputSettings);
    for (const [field, value] of Object.entries(inputs.values)) {
      const locked = inputs.locked.includes(field);
      (overrides.values[field] ??= []).push({
        ...space,
        value,
        locked,
        canReset: space.canReset && !locked,
      });
    }
  }
  return overrides;
}

/** A space {@link resetSpaceSettings} wrote. */
export interface ResetSpace {
  spaceId: string;
  changes: Record<string, readonly [before: unknown, after: unknown]>;
}

/** What {@link resetSpaceSettings} returns to the organization's: a column setting, or one input value. */
export type ResetTarget = { setting: ColumnSetting } | { setting: "value"; field: string };

/**
 * Return each of `spaceIds` to the organization's value of `target`, in one transaction: the
 * `packages` row FOR SHARE, then the spaces' placement rows FOR UPDATE in space id order (steps 1
 * and 7 of `oauth-clients.ts`'s lock order). A space keeping no value of its own is left as is;
 * a space locking the input field refuses the whole request (`input_field_locked`). The spaces
 * written, each with the values it held and now inherits (`changes`, as `auditDiff` takes them: an
 * input value is the agent's data, so a `value` reset records none).
 */
export async function resetSpaceSettings(
  orgId: string,
  packageId: string,
  spaceIds: readonly string[],
  target: ResetTarget,
): Promise<ResetSpace[]> {
  return db.transaction(async (tx) => {
    await lockPlaceablePackage(tx, orgId, packageId, "share");
    const { modelId: orgModelId } = await readOrgPackageSettings(orgId, packageId, tx);
    const rows = await tx
      .select()
      .from(spacePackages)
      .where(placementRowsWhere(orgId, packageId, spaceIds))
      .orderBy(spacePackages.spaceId)
      .for("update");
    const written: ResetSpace[] = [];
    for (const row of rows) {
      const inputs = readInputSettings(row.inputSettings);
      let set: Partial<typeof spacePackages.$inferInsert>;
      let changes: ResetSpace["changes"] = {};
      if (target.setting === "value") {
        if (inputs.locked.includes(target.field)) {
          throw new ApiError({
            status: 400,
            code: "input_field_locked",
            title: "Input Field Locked",
            detail: `Space '${row.spaceId}' locks the input field '${target.field}': unlock it there first.`,
            param: "field",
          });
        }
        if (!Object.hasOwn(inputs.values, target.field)) continue;
        const values = Object.fromEntries(
          Object.entries(inputs.values).filter(([field]) => field !== target.field),
        );
        set = { inputSettings: { values, locked: inputs.locked } };
      } else {
        const { own, inherit } = COLUMN_SETTINGS[target.setting];
        if (own(row, orgModelId) === undefined) continue;
        set = inherit;
        changes = Object.fromEntries(
          Object.entries(inherit).map(([column, inherited]) => [
            // The audit names `generationConfig` as the wire does.
            column === "generationConfig" ? "generation" : column,
            [row[column as keyof typeof row], inherited],
          ]),
        );
      }
      await tx
        .update(spacePackages)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(spacePackages.spaceId, row.spaceId), eq(spacePackages.packageId, packageId)));
      written.push({ spaceId: row.spaceId, changes });
    }
    return written;
  });
}
