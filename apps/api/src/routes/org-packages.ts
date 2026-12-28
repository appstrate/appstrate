// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings, which every space inherits where it sets
 * none of its own (`services/package-settings.ts` states the rule). Org context only: no space.
 */

import { Hono, type Context } from "hono";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { z } from "zod";
import { readJsonBody } from "@appstrate/core/request-body";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { invalidRequest, notFound } from "../lib/errors.ts";
import {
  assertPermission,
  permissionDenied,
  requireAnyCeiling,
  requireAnyPermission,
} from "../middleware/require-permission.ts";
import { requireOrgWideCredential } from "../middleware/require-org-wide-credential.ts";
import { packagePermission } from "@appstrate/core/permissions";
import { packageAccessSpaces, type PackageReach } from "../lib/package-access.ts";
import { requirePackageContentRead } from "../middleware/guards.ts";
import { getPackage } from "../services/package-catalog.ts";
import { storedInputValues } from "../services/input-resolution.ts";
import { generationForModelPatch } from "../services/org-models.ts";
import { runSizeSchema } from "../services/run-limits.ts";
import {
  listSettingOverrides,
  readOrgPackageSettings,
  resetSpaceSettings,
  updateOrgPackageSettings,
  type OrgSettingsPatch,
  type ResetTarget,
  type VisibleSpace,
} from "../services/org-package-settings.ts";
import type { OrgPackageSettings } from "../services/package-settings.ts";
import { recordAuditsFromContext } from "../services/audit.ts";
import {
  changedInputFields,
  CONNECTION_SWITCH_AUDITS,
  recordSettingsChanges,
} from "../services/package-settings-audit.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import { agentInputSchema } from "./agents.ts";
import { agentWriter } from "../services/assistant/lock.ts";

/** Body of `PATCH /api/org-packages/{scope}/{name}/settings`: the space doors' spellings (`PATCH /api/spaces/{id}/packages/…`). */
export const orgPackageSettingsPatchSchema = z
  .object({
    modelId: z.string().min(1).nullable().optional(),
    generation: modelGenerationSettingsSchema.nullable().optional(),
    run_size: runSizeSchema.nullable().optional(),
    values: z.record(z.string(), z.unknown()).overwrite(toPgSafe).optional(),
    block_user_connections: z.boolean().optional(),
    refuse_broader_connections: z.boolean().optional(),
  })
  .strict();

type OrgSettingsBody = z.infer<typeof orgPackageSettingsPatchSchema>;

/** The fields each package type has; a field of another type is a 400. */
const FIELDS_BY_TYPE: Record<"agent" | "integration", readonly (keyof OrgSettingsBody)[]> = {
  agent: ["modelId", "generation", "run_size", "values"],
  integration: ["block_user_connections", "refuse_broader_connections"],
};

/** The permission that writes a type's settings at the organization's level. */
const CONFIGURE = {
  agent: ["org-agents", "configure"],
  integration: ["org-integrations", "configure"],
} as const;

/** The permission that writes a type's settings in a space: its own doors' guard. */
const SPACE_CONFIGURE = {
  agent: "agents:configure",
  integration: "integrations:configure",
} as const;

/** The spaces a reset to the organization's level names: at least one, each once. */
export const resetSpaceIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "space_ids must be unique");

/** Body of `POST /api/org-packages/{scope}/{name}/settings/reset`: the PATCH's spellings. */
export const orgPackageSettingsResetSchema = z
  .object({
    setting: z.enum([
      "model",
      "run_size",
      "block_user_connections",
      "refuse_broader_connections",
      "value",
    ]),
    field: z.string().min(1).optional(),
    space_ids: resetSpaceIdsSchema,
  })
  .strict()
  .refine((body) => (body.setting === "value") === (body.field !== undefined), {
    message: '`field` names the input field to reset, with `setting: "value"` and only then',
    path: ["field"],
  });

type ResetSetting = z.infer<typeof orgPackageSettingsResetSchema>["setting"];

/** Each setting a reset takes: its package type and its service name. */
const RESETS: Record<
  ResetSetting,
  { type: "agent" | "integration"; setting: ResetTarget["setting"] }
> = {
  model: { type: "agent", setting: "model" },
  run_size: { type: "agent", setting: "runSize" },
  value: { type: "agent", setting: "value" },
  block_user_connections: { type: "integration", setting: "blockUserConnections" },
  refuse_broader_connections: { type: "integration", setting: "refuseBroaderConnections" },
};

/** The overriding spaces of one setting, on the wire (an input value's with its `locked`). */
const wireSpaces = <S extends VisibleSpace & { value: unknown }>(spaces: S[]) =>
  spaces.map(({ canReset, ...space }) => ({ ...space, can_reset: canReset }));

/** The one answer of every method: the organization's level, and the spaces overriding it. */
async function wire(
  orgId: string,
  pkg: { id: string; visibleSpaces: VisibleSpace[] },
  settings: OrgPackageSettings,
) {
  const overrides = await listSettingOverrides(orgId, pkg.id, pkg.visibleSpaces, settings.modelId);
  return {
    packageId: pkg.id,
    modelId: settings.modelId,
    generation: settings.generationConfig,
    run_size: settings.runSize,
    values: settings.values,
    block_user_connections: settings.blockUserConnections,
    refuse_broader_connections: settings.refuseBroaderConnections,
    overrides: {
      model: wireSpaces(overrides.model),
      run_size: wireSpaces(overrides.runSize),
      block_user_connections: wireSpaces(overrides.blockUserConnections),
      refuse_broader_connections: wireSpaces(overrides.refuseBroaderConnections),
      values: Object.fromEntries(
        Object.entries(overrides.values).map(([field, spaces]) => [field, wireSpaces(spaces)]),
      ),
    },
  };
}

/**
 * The package its content read admitted (`reach`, {@link assertPackageContentRead}), when it has
 * settings: an agent's `agents:run` opens its launch form, not its settings. 404 otherwise: a skill
 * has none. `visibleSpaces`: the spaces where the caller holds the type's read, the only ones an
 * answer may name, each with whether the caller configures the type there (`canReset`), from the
 * caller's team spaces alone with `teamSpacesOnly` (the read judged so too).
 */
export async function loadConfigurable(
  c: Context<AppEnv>,
  reach: PackageReach,
  { teamSpacesOnly = false } = {},
) {
  const { id, type } = reach;
  if (type !== "agent" && type !== "integration") throw notFound(`Package '${id}' not found`);
  const read = packagePermission(type, "read");
  const visibleSpaces = (await packageAccessSpaces(c))
    .filter(
      (space) => space.permissions.has(read) && (!teamSpacesOnly || space.ownerUserId === null),
    )
    .map(({ id, name, permissions }) => ({
      id,
      name,
      canReset: permissions.has(SPACE_CONFIGURE[type]),
    }));
  return { id, type, visibleSpaces };
}

/**
 * A reset names spaces the caller sees, each one it may reset — the whole request or nothing: an
 * unseen space is a 404, as an unknown one (not confirmed to exist), and a space where the caller
 * lacks `permission` (its `can_reset` false) a 403.
 */
export function assertResettable(
  c: Context<AppEnv>,
  visibleSpaces: readonly VisibleSpace[],
  spaceIds: readonly string[],
  permission: string,
): void {
  const visible = new Map(visibleSpaces.map((space) => [space.id, space]));
  const unseen = spaceIds.find((id) => !visible.has(id));
  if (unseen) throw notFound(`Space '${unseen}' not found in this organization`);
  if (spaceIds.some((id) => !visible.get(id)!.canReset)) throw permissionDenied(c, permission);
}

/** The agent's input schema, as `PUT …/input-settings` holds its values to it. */
async function inputSchemaOf(c: Context<AppEnv>, packageId: string) {
  const loaded = await getPackage(packageId, getOrgScope(c).orgId);
  if (!loaded) throw notFound(`Package '${packageId}' not found`);
  return agentInputSchema(c, loaded);
}

/**
 * Input values merge at the level of the input field: a field sent replaces its whole value (an
 * object included, never merged into the stored one), `null` removes it, a field not sent is
 * unchanged. Not RFC 7396's recursive merge.
 */
const mergeFields = (stored: Record<string, unknown>, sent: Record<string, unknown>) =>
  Object.fromEntries(Object.entries({ ...stored, ...sent }).filter(([, value]) => value !== null));

export function createOrgPackagesRouter() {
  const router = new Hono<AppEnv>();

  // Decided per type in `loadConfigurable`; a delegated credential's ceiling caps it first.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/settings`,
    requireAnyCeiling(["agents:read", "integrations:read"]),
    requirePackageContentRead(),
    async (c) => {
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, c.get("contentRead"));
      return c.json(await wire(orgId, pkg, await readOrgPackageSettings(orgId, pkg.id)));
    },
  );

  router.patch(
    `/${SCOPED_PACKAGE_ROUTE}/settings`,
    // Before any read: a caller who configures no type learns nothing about the package.
    requireAnyPermission(["org-agents:configure", "org-integrations:configure"]),
    requireOrgWideCredential(),
    requirePackageContentRead(),
    async (c) => {
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, c.get("contentRead"));
      const [resource, action] = CONFIGURE[pkg.type];
      assertPermission(c, resource, action);
      const body = await readJsonBody(c, orgPackageSettingsPatchSchema);
      const foreign = (Object.keys(body) as (keyof OrgSettingsBody)[]).filter(
        (field) => body[field] !== undefined && !FIELDS_BY_TYPE[pkg.type].includes(field),
      );
      if (foreign.length > 0) {
        throw invalidRequest(`An ${pkg.type} has no setting '${foreign[0]}'`, foreign[0]);
      }

      // What resolves through `db` is read before the write's transaction: PGlite's one connection
      // cannot serve it under it. The stored model matters only to settings sent without one.
      const { values: sent } = body;
      const schema = sent && (await inputSchemaOf(c, pkg.id));
      const storedModelId =
        body.modelId === undefined && body.generation !== undefined
          ? (await readOrgPackageSettings(orgId, pkg.id)).modelId
          : null;
      const patch: OrgSettingsPatch = {
        modelId: body.modelId,
        generationConfig: await generationForModelPatch(
          orgId,
          pkg.id,
          { modelId: body.modelId, generation: body.generation },
          { modelId: storedModelId, inheritedModelId: null },
          "generation",
        ),
        runSize: body.run_size,
        blockUserConnections: body.block_user_connections,
        refuseBroaderConnections: body.refuse_broader_connections,
        values:
          sent && schema && ((stored) => storedInputValues(schema, mergeFields(stored, sent))),
      };
      const { before, after } = await updateOrgPackageSettings(
        agentWriter(c),
        orgId,
        pkg.id,
        patch,
      );
      await recordSettingsChanges(c, [
        {
          packageId: pkg.id,
          level: "organization",
          changes: {
            modelId: [before.modelId, after.modelId],
            generation: [before.generationConfig, after.generationConfig],
            runSize: [before.runSize, after.runSize],
            blockUserConnections: [before.blockUserConnections, after.blockUserConnections],
            refuseBroaderConnections: [
              before.refuseBroaderConnections,
              after.refuseBroaderConnections,
            ],
          },
          fields: changedInputFields(before.values, after.values),
        },
      ]);
      return c.json(await wire(orgId, pkg, after));
    },
  );

  // Decided per named space in the handler: the type's space configure, the space doors' guard.
  router.post(
    `/${SCOPED_PACKAGE_ROUTE}/settings/reset`,
    requireAnyCeiling(["agents:configure", "integrations:configure"]),
    requirePackageContentRead(),
    async (c) => {
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, c.get("contentRead"));
      const body = await readJsonBody(c, orgPackageSettingsResetSchema);
      const reset = RESETS[body.setting];
      if (reset.type !== pkg.type) {
        throw invalidRequest(`An ${pkg.type} has no setting '${body.setting}'`, "setting");
      }
      assertResettable(c, pkg.visibleSpaces, body.space_ids, SPACE_CONFIGURE[pkg.type]);

      const target: ResetTarget =
        reset.setting === "value"
          ? { setting: "value", field: body.field! }
          : { setting: reset.setting };
      const written = await resetSpaceSettings(
        agentWriter(c),
        orgId,
        pkg.id,
        body.space_ids,
        target,
      );
      // A connection switch is the integration's own trail, written by its door in a space too.
      if (
        reset.setting === "blockUserConnections" ||
        reset.setting === "refuseBroaderConnections"
      ) {
        const { action, after } = CONNECTION_SWITCH_AUDITS[reset.setting];
        await recordAuditsFromContext(
          c,
          written.map((space) => ({
            action,
            resourceType: "integration",
            resourceId: pkg.id,
            after: after(false),
            spaceIdOverride: space.spaceId,
          })),
        );
      } else {
        await recordSettingsChanges(
          c,
          written.map((space) => ({
            packageId: pkg.id,
            level: "space" as const,
            spaceId: space.spaceId,
            changes: space.changes,
            fields: target.setting === "value" ? [target.field] : [],
          })),
        );
      }
      return c.json(await wire(orgId, pkg, await readOrgPackageSettings(orgId, pkg.id)));
    },
  );

  return router;
}
