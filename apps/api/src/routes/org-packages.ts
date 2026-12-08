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
import { invalidRequest, notFound } from "../lib/errors.ts";
import {
  assertPermission,
  requireAnyCeiling,
  requireAnyPermission,
} from "../middleware/require-permission.ts";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { spaces } from "@appstrate/db/schema";
import { packagePermission } from "@appstrate/core/permissions";
import {
  defaultDefinitionSelector,
  findPackageRow,
  packageAccessSpaces,
  resolvePackageHome,
} from "../lib/package-access.ts";
import { callerPersonalOwnerId } from "../lib/view-as.ts";
import { getPackage } from "../services/package-catalog.ts";
import { resolveAgentRunVersion } from "../services/agent-version-resolver.ts";
import { storedInputValues } from "../services/input-resolution.ts";
import { generationForModelPatch } from "../services/org-models.ts";
import { runSizeSchema } from "../services/run-limits.ts";
import {
  readOrgPackageSettings,
  updateOrgPackageSettings,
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

function wire(packageId: string, settings: OrgPackageSettings) {
  return {
    packageId,
    modelId: settings.modelId,
    generation_config: settings.generationConfig,
    proxyId: settings.proxyId,
    run_size: settings.runSize,
    values: settings.values,
    block_user_connections: settings.blockUserConnections,
  };
}

/**
 * The package, when it has settings and the caller holds the type's read in a space where it is
 * readable by `GET …/home`'s rule (`resolvePackageHome`): an agent's `agents:run` opens its
 * launch form, not its settings. Configuring the type adds nothing to that sight, and a package
 * homed in a personal space is its owner's alone, wherever it is placed (RBAC spec §3.6). 404
 * otherwise: a skill has no settings, and an unreadable package is not confirmed to exist.
 */
async function loadConfigurable(c: Context<AppEnv>, packageId: string) {
  const pkg = await findPackageRow(packageId, getOrgScope(c).orgId);
  if (pkg?.type === "agent" || pkg?.type === "integration") {
    const [home, accessible, [homeSpace]] = await Promise.all([
      resolvePackageHome(c, packageId),
      packageAccessSpaces(c),
      pkg.homeSpaceId
        ? db
            .select({ ownerUserId: spaces.ownerUserId })
            .from(spaces)
            .where(eq(spaces.id, pkg.homeSpaceId))
        : [],
    ]);
    const read = packagePermission(pkg.type, "read");
    const reads = home?.read_space_ids.some((id) =>
      accessible.find((space) => space.id === id)?.permissions.has(read),
    );
    const owner = homeSpace?.ownerUserId ?? null;
    if (reads && (owner === null || owner === callerPersonalOwnerId(c))) {
      return { id: packageId, type: pkg.type };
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
      const pkg = await loadConfigurable(c, packageIdOf(c));
      return c.json(wire(pkg.id, await readOrgPackageSettings(getOrgScope(c).orgId, pkg.id)));
    },
  );

  router.patch(
    `/${SCOPED_PACKAGE_ROUTE}/settings`,
    // Before any read: a caller who configures no type learns nothing about the package.
    requireAnyPermission(["org-agents:configure", "org-integrations:configure"]),
    async (c) => {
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
        values: [before.values, after.values],
        blockUserConnections: [before.blockUserConnections, after.blockUserConnections],
      });
      if (diff) {
        await recordAuditFromContext(c, {
          action: "package.org_settings_updated",
          resourceType: "package",
          resourceId: pkg.id,
          ...diff,
        });
      }
      return c.json(wire(pkg.id, after));
    },
  );

  return router;
}
