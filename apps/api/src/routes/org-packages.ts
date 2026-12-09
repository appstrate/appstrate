// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings, which every space inherits where it sets
 * none of its own (`services/package-settings.ts` states the rule). Org context only: no space.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { readJsonBody } from "@appstrate/core/request-body";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { asJSONSchemaObject } from "@appstrate/core/form";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import {
  assertPermission,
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
import { storedInputValues } from "../services/input-resolution.ts";
import { generationForModelPatch } from "../services/org-models.ts";
import { runSizeSchema } from "../services/run-limits.ts";
import {
  listSettingOverrides,
  readOrgPackageSettings,
  updateOrgPackageSettings,
  type NamedSpace,
  type OrgSettingsPatch,
} from "../services/org-package-settings.ts";
import type { OrgPackageSettings } from "../services/package-settings.ts";
import { auditDiff, recordAuditFromContext } from "../services/audit.ts";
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

/** The one answer of both methods: the organization's level, and the spaces overriding it. */
async function wire(
  orgId: string,
  pkg: { id: string; visibleSpaces: NamedSpace[] },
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
      model: overrides.model,
      proxy: overrides.proxy,
      run_size: overrides.runSize,
      block_user_connections: overrides.blockUserConnections,
      values: overrides.values,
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
 * may name.
 */
async function loadConfigurable(c: Context<AppEnv>, packageId: string) {
  const [home, accessible] = await Promise.all([
    resolvePackageHome(c, packageId),
    packageAccessSpaces(c),
  ]);
  if (home?.type === "agent" || home?.type === "integration") {
    const read = packagePermission(home.type, "read");
    const visibleSpaces = accessible
      .filter((space) => space.permissions.has(read))
      .map(({ id, name }) => ({ id, name }));
    if (visibleSpaces.some((space) => home.read_space_ids.includes(space.id))) {
      return { id: packageId, type: home.type, visibleSpaces };
    }
  }
  throw notFound(`Package '${packageId}' not found`);
}

/** The agent's stored values, held to its input schema as `PUT …/input-settings` holds them. */
async function agentInputValues(
  c: Context<AppEnv>,
  packageId: string,
  values: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const loaded = await getPackage(packageId, getOrgScope(c).orgId);
  if (!loaded) throw notFound(`Package '${packageId}' not found`);
  const { selector } = await defaultDefinitionSelector(c, loaded);
  const { agent } = await resolveAgentRunVersion(loaded, selector);
  return storedInputValues(
    asJSONSchemaObject(agent.manifest.input?.schema ?? { type: "object", properties: {} }),
    values,
  );
}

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
      if (!callerActsOrgWide(c)) {
        throw forbidden(
          "Writing the organization's settings of a package requires a user credential unconfined to spaces.",
        );
      }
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

      // The stored model is read outside the write's transaction: resolving models queries `db`,
      // which PGlite's one connection cannot serve under it. The result applies to the locked row.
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
        values:
          body.values === undefined ? undefined : await agentInputValues(c, pkg.id, body.values),
      };
      const { before, after } = await updateOrgPackageSettings(orgId, pkg.id, patch);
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

  return router;
}
