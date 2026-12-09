// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings, which every space inherits where it sets
 * none of its own (`services/package-settings.ts` states the rule). Org context only: no space.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { readJsonBody } from "@appstrate/core/request-body";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { asJSONSchemaObject, type JSONSchemaObject } from "@appstrate/core/form";
import type { AuditPayload } from "@appstrate/core/module";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import {
  assertPermission,
  permissionDenied,
  requireAnyCeiling,
  requireAnyPermission,
} from "../middleware/require-permission.ts";
import { packagePermission } from "@appstrate/core/permissions";
import {
  callerActsOrgWide,
  defaultDefinitionSelector,
  packageAccessSpaces,
  resolvePackageHome,
} from "../lib/package-access.ts";
import { getPackage } from "../services/package-catalog.ts";
import { resolveAgentRunVersion } from "../services/agent-version-resolver.ts";
import {
  assertLockedFieldsSatisfiable,
  assertOrgValuesKeepLocksSatisfiable,
  storedInputValues,
} from "../services/input-resolution.ts";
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
import { auditDiff, recordAuditFromContext, recordAuditsFromContext } from "../services/audit.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";

/** Body of `PATCH /api/org-packages/{scope}/{name}/settings`: the space doors' spellings. */
export const orgPackageSettingsPatchSchema = z
  .object({
    modelId: z.string().min(1).nullable().optional(),
    generation_config: modelGenerationSettingsSchema.nullable().optional(),
    proxyId: z.string().min(1).nullable().optional(),
    run_size: runSizeSchema.nullable().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
    block_user_connections: z.boolean().optional(),
  })
  .strict();

type OrgSettingsBody = z.infer<typeof orgPackageSettingsPatchSchema>;

/** The fields each package type has; a field of another type is a 400. */
const FIELDS_BY_TYPE: Record<"agent" | "integration", readonly (keyof OrgSettingsBody)[]> = {
  agent: ["modelId", "generation_config", "proxyId", "run_size", "values"],
  integration: ["block_user_connections"],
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

/** Body of `POST /api/org-packages/{scope}/{name}/settings/reset`: the PATCH's spellings. */
export const orgPackageSettingsResetSchema = z
  .object({
    setting: z.enum(["model", "proxy", "run_size", "block_user_connections", "value"]),
    field: z.string().min(1).optional(),
    space_ids: z
      .array(z.string().min(1))
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length, "space_ids must be unique"),
  })
  .strict()
  .refine((body) => (body.setting === "value") === (body.field !== undefined), {
    message: '`field` names the input field to reset, with `setting: "value"` and only then',
    path: ["field"],
  });

type ResetSetting = z.infer<typeof orgPackageSettingsResetSchema>["setting"];

/** Each setting a reset takes: its package type, its service name and the space door's audit. */
const RESETS: Record<
  ResetSetting,
  {
    type: "agent" | "integration";
    setting: ResetTarget["setting"];
    action: string;
    after: (space: { locked: string[] }) => AuditPayload;
  }
> = {
  model: {
    type: "agent",
    setting: "model",
    action: "agent.model_updated",
    after: () => ({ modelId: null, generation: null }),
  },
  proxy: {
    type: "agent",
    setting: "proxy",
    action: "agent.proxy_updated",
    after: () => ({ proxyId: null }),
  },
  run_size: {
    type: "agent",
    setting: "runSize",
    action: "agent.run_size_updated",
    after: () => ({ runSize: null }),
  },
  value: {
    type: "agent",
    setting: "value",
    action: "agent.input_settings_updated",
    after: ({ locked }) => ({ locked }),
  },
  block_user_connections: {
    type: "integration",
    setting: "blockUserConnections",
    action: "integration.block_user_connections.updated",
    after: () => ({ blocked: false }),
  },
};

/** The overriding spaces of one setting, on the wire. */
const wireSpaces = (spaces: (VisibleSpace & { value: unknown })[]) =>
  spaces.map(({ id, name, value, canReset }) => ({ id, name, value, can_reset: canReset }));

/** The one answer of every method: the organization's level, and the spaces overriding it. */
async function wire(
  orgId: string,
  pkg: { id: string; visibleSpaces: VisibleSpace[] },
  settings: OrgPackageSettings,
) {
  const overrides = await listSettingOverrides(orgId, pkg.id, pkg.visibleSpaces);
  return {
    packageId: pkg.id,
    modelId: settings.modelId,
    generation_config: settings.generationConfig,
    proxyId: settings.proxyId,
    run_size: settings.runSize,
    values: settings.values,
    block_user_connections: settings.blockUserConnections,
    overrides: {
      model: wireSpaces(overrides.model),
      proxy: wireSpaces(overrides.proxy),
      run_size: wireSpaces(overrides.runSize),
      block_user_connections: wireSpaces(overrides.blockUserConnections),
      values: Object.fromEntries(
        Object.entries(overrides.values).map(([field, spaces]) => [field, wireSpaces(spaces)]),
      ),
    },
  };
}

/**
 * The package, when it has settings and the caller holds the type's read in a space where it is
 * readable by `GET …/home`'s rule (`resolvePackageHome`): an agent's `agents:run` opens its
 * launch form, not its settings, and configuring the type adds nothing to that sight. A package
 * homed in another member's personal space is seen where it is placed, never in its home (RBAC
 * spec §3.6). 404 otherwise: a skill has no settings, and an unreadable package is not confirmed
 * to exist. `visibleSpaces`: the spaces where the caller holds that read, the only ones an answer
 * may name, each with whether the caller configures the type there (`canReset`).
 */
async function loadConfigurable(c: Context<AppEnv>, packageId: string) {
  const [home, accessible] = await Promise.all([
    resolvePackageHome(c, packageId),
    packageAccessSpaces(c),
  ]);
  if (home?.type === "agent" || home?.type === "integration") {
    const { type } = home;
    const read = packagePermission(type, "read");
    const visibleSpaces = accessible
      .filter((space) => space.permissions.has(read))
      .map(({ id, name, permissions }) => ({
        id,
        name,
        canReset: permissions.has(SPACE_CONFIGURE[type]),
      }));
    if (visibleSpaces.some((space) => home.read_space_ids.includes(space.id))) {
      return { id: packageId, type, visibleSpaces };
    }
  }
  throw notFound(`Package '${packageId}' not found`);
}

/** The agent's input schema, of the definition `PUT …/input-settings` holds its values to. */
async function agentInputSchema(c: Context<AppEnv>, packageId: string): Promise<JSONSchemaObject> {
  const loaded = await getPackage(packageId, getOrgScope(c).orgId);
  if (!loaded) throw notFound(`Package '${packageId}' not found`);
  const { selector } = await defaultDefinitionSelector(c, loaded);
  const { agent } = await resolveAgentRunVersion(loaded, selector);
  return asJSONSchemaObject(agent.manifest.input?.schema ?? { type: "object", properties: {} });
}

const ORG_WIDE_ONLY =
  "Writing the organization's settings of a package requires a user credential unconfined to spaces.";

export function createOrgPackagesRouter() {
  const router = new Hono<AppEnv>();
  const packageIdOf = (c: Context<AppEnv>) => `${c.req.param("scope")!}/${c.req.param("name")!}`;

  // Decided per type in `loadConfigurable`; a delegated credential's ceiling caps it first.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/settings`,
    requireAnyCeiling(["agents:read", "integrations:read"]),
    async (c) => {
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, packageIdOf(c));
      return c.json(await wire(orgId, pkg, await readOrgPackageSettings(orgId, pkg.id)));
    },
  );

  router.patch(
    `/${SCOPED_PACKAGE_ROUTE}/settings`,
    // Before any read: a caller who configures no type learns nothing about the package.
    requireAnyPermission(["org-agents:configure", "org-integrations:configure"]),
    async (c) => {
      if (!callerActsOrgWide(c)) throw forbidden(ORG_WIDE_ONLY);
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, packageIdOf(c));
      const [resource, action] = CONFIGURE[pkg.type];
      assertPermission(c, resource, action);
      const body = await readJsonBody(c, orgPackageSettingsPatchSchema);
      const foreign = (Object.keys(body) as (keyof OrgSettingsBody)[]).filter(
        (field) => body[field] !== undefined && !FIELDS_BY_TYPE[pkg.type].includes(field),
      );
      if (foreign.length > 0) {
        throw invalidRequest(`An ${pkg.type} has no setting '${foreign[0]}'`, foreign[0]);
      }

      // The stored model and the input schema are read outside the write's transaction: resolving
      // them queries `db`, which PGlite's one connection cannot serve under it.
      const schema = body.values === undefined ? undefined : await agentInputSchema(c, pkg.id);
      const patch: OrgSettingsPatch = {
        modelId: body.modelId,
        generationConfig: await generationForModelPatch(
          orgId,
          pkg.id,
          { modelId: body.modelId, generation: body.generation_config },
          {
            modelId: (await readOrgPackageSettings(orgId, pkg.id)).modelId,
            inheritedModelId: null,
          },
          "generation_config",
        ),
        proxyId: body.proxyId,
        runSize: body.run_size,
        blockUserConnections: body.block_user_connections,
        values: schema && body.values && storedInputValues(schema, body.values),
      };
      const { before, after } = await updateOrgPackageSettings(
        orgId,
        pkg.id,
        patch,
        (spaces, values) => assertOrgValuesKeepLocksSatisfiable(schema, spaces, values),
      );
      const diff = auditDiff({
        modelId: [before.modelId, after.modelId],
        generationConfig: [before.generationConfig, after.generationConfig],
        proxyId: [before.proxyId, after.proxyId],
        runSize: [before.runSize, after.runSize],
        blockUserConnections: [before.blockUserConnections, after.blockUserConnections],
      });
      // Input values are the agent's data: the trail names the fields that changed, never a value.
      const values = [...new Set([...Object.keys(before.values), ...Object.keys(after.values)])]
        .filter((field) => !Bun.deepEquals(before.values[field], after.values[field]))
        .sort();
      if (diff || values.length > 0) {
        await recordAuditFromContext(c, {
          action: "package.org_settings_updated",
          resourceType: "package",
          resourceId: pkg.id,
          before: diff?.before ?? null,
          after: { ...diff?.after, ...(values.length > 0 ? { values } : {}) },
        });
      }
      return c.json(await wire(orgId, pkg, after));
    },
  );

  // Decided per named space in the handler: the type's space configure, the space doors' guard.
  router.post(
    `/${SCOPED_PACKAGE_ROUTE}/settings/reset`,
    requireAnyCeiling(["agents:configure", "integrations:configure"]),
    async (c) => {
      // The reset writes spaces from the organization's view: the same credential as its write.
      if (!callerActsOrgWide(c)) throw forbidden(ORG_WIDE_ONLY);
      const { orgId } = getOrgScope(c);
      const pkg = await loadConfigurable(c, packageIdOf(c));
      const body = await readJsonBody(c, orgPackageSettingsResetSchema);
      const reset = RESETS[body.setting];
      if (reset.type !== pkg.type) {
        throw invalidRequest(`An ${pkg.type} has no setting '${body.setting}'`, "setting");
      }
      // The whole request or nothing: an unseen space is not confirmed to exist.
      const visible = new Map(pkg.visibleSpaces.map((space) => [space.id, space]));
      const unseen = body.space_ids.find((id) => !visible.has(id));
      if (unseen) throw notFound(`Space '${unseen}' not found in this organization`);
      if (body.space_ids.some((id) => !visible.get(id)!.canReset)) {
        throw permissionDenied(c, SPACE_CONFIGURE[pkg.type]);
      }

      const target: ResetTarget =
        reset.setting === "value"
          ? { setting: "value", field: body.field! }
          : { setting: reset.setting };
      // Read outside the transaction, as the PATCH reads them: PGlite's one connection.
      const schema = target.setting === "value" ? await agentInputSchema(c, pkg.id) : undefined;
      const organization = await readOrgPackageSettings(orgId, pkg.id);
      const written = await resetSpaceSettings(orgId, pkg.id, body.space_ids, target, (inputs) =>
        assertLockedFieldsSatisfiable(schema, inputs.locked, inputs.values, organization.values),
      );
      await recordAuditsFromContext(
        c,
        written.map((space) => ({
          action: reset.action,
          resourceType: reset.type,
          resourceId: pkg.id,
          after: reset.after(space),
          spaceIdOverride: space.spaceId,
        })),
      );
      return c.json(await wire(orgId, pkg, await readOrgPackageSettings(orgId, pkg.id)));
    },
  );

  return router;
}
