// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's own settings of a package, inherited by every space
 * (`services/package-settings.ts` states how they combine with a space's). Org-level like
 * `/api/org-integrations`: no `X-Space-Id`, which is why this is not under `/api/packages`, a
 * space-scoped family. A new router rather than more of `routes/packages.ts`, which is already
 * the largest route file.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { makePermissionGuard } from "@appstrate/core/permissions";
import { readJsonBody } from "@appstrate/core/request-body";
import type { PackageType } from "@appstrate/core/validation";
import { db } from "@appstrate/db/client";
import type { AppEnv } from "../types/index.ts";
import { invalidRequest, notFound, validationFailed } from "../lib/errors.ts";
import { getOrgScope } from "../lib/scope.ts";
import { packageAccessSpaces, packageDetailSpaces } from "../lib/package-access.ts";
import { requireAnyPermission } from "../middleware/require-permission.ts";
import { recordAuditFromContext, auditDiff } from "../services/audit.ts";
import {
  findOrgSettingsPackage,
  getOrgPackageSettings,
  listSpaceOverrides,
  updateOrgPackageSettings,
} from "../services/org-package-settings.ts";
import { settleGenerationConfig } from "../services/org-models.ts";
import { getPackage } from "../services/package-catalog.ts";
import { getLatestVersionId } from "../services/package-versions.ts";
import {
  resolveAgentRunManifest,
  VERSION_SELECTOR_DRAFT,
  VERSION_SELECTOR_PUBLISHED,
} from "../services/agent-version-resolver.ts";
import { assertLockedFieldsSatisfiable } from "../services/input-resolution.ts";
import { validateAgainstSchema } from "../services/schema.ts";
import { dropLockedFieldsFromSchedules } from "../services/scheduler.ts";
import type { PackageSettingValues } from "../services/package-settings.ts";

/**
 * The body: the same field names the space's doors use for the same settings (`PATCH
 * /api/spaces/{id}/packages/…` for model and proxy, `PUT …/input-settings` for the inputs,
 * `PATCH /api/integrations/{id}/settings` for the lock). Merge semantics: absent leaves a setting
 * as stored, `null` clears a nullable one; `values` and `locked_fields` each replace their own
 * member whole.
 */
export const orgPackageSettingsPatchSchema = z
  .object({
    modelId: z.string().nullable().optional(),
    generation_config: modelGenerationSettingsSchema.nullable().optional(),
    proxyId: z.string().nullable().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
    locked_fields: z.array(z.string().min(1)).optional(),
    block_user_connections: z.boolean().optional(),
  })
  .strict();

type OrgPackageSettingsPatch = z.infer<typeof orgPackageSettingsPatchSchema>;

/** The fields that only mean something for one package type: refused with a 400 on the other. */
const AGENT_FIELDS = [
  "modelId",
  "generation_config",
  "proxyId",
  "values",
  "locked_fields",
] as const;
const INTEGRATION_FIELDS = ["block_user_connections"] as const;

/** Who may configure the organization's settings of a package of this type; other types have none. */
const CONFIGURE_PERMISSION: Partial<Record<PackageType, string>> = {
  agent: "org-agents:configure",
  integration: "org-integrations:configure",
};

/**
 * THE authorization of both verbs, in the order that keeps 403 and 404 independent (the one of
 * `PATCH /api/spaces/{id}/packages/…`): a caller holding neither permission is refused before any
 * lookup; the package must then be the organization's or the deployment's (an opaque 404, so a
 * foreign package is indistinguishable from a missing one); only then the permission of its type.
 * Runs before the body is read.
 */
async function assertOrgSettingsAccess(c: Context<AppEnv>, packageId: string) {
  await requireAnyPermission(Object.values(CONFIGURE_PERMISSION) as string[])(c, async () => {});
  const pkg = await findOrgSettingsPackage(c.get("orgId"), packageId);
  const permission = pkg ? CONFIGURE_PERMISSION[pkg.type as PackageType] : undefined;
  if (!pkg || !permission) throw notFound(`Package '${packageId}' not found`);
  await makePermissionGuard(permission)(c, async () => {});
  return { id: pkg.id, type: pkg.type as PackageType, source: pkg.source };
}

/** A field that does not apply to the package's type is a 400 naming it. */
function assertFieldsApply(type: PackageType, body: OrgPackageSettingsPatch): void {
  const refused = type === "agent" ? INTEGRATION_FIELDS : AGENT_FIELDS;
  for (const field of refused) {
    if (body[field] !== undefined) {
      throw invalidRequest(
        `'${field}' does not apply to an organization's settings of ${type}s`,
        field,
      );
    }
  }
}

/** The one resource both verbs answer: the organization's own values and the spaces that override them. */
async function respondSettings(
  c: Context<AppEnv>,
  pkg: { id: string; type: PackageType },
  org: PackageSettingValues,
) {
  const orgId = c.get("orgId");
  const { read_space_ids: readable } = await packageDetailSpaces(
    orgId,
    pkg.id,
    pkg.type,
    await packageAccessSpaces(c),
  );
  const overrides = await listSpaceOverrides(orgId, pkg.id, org, readable);
  return c.json({
    object: "org_package_settings",
    packageId: pkg.id,
    type: pkg.type,
    modelId: org.modelId,
    generation_config: org.generationConfig,
    proxyId: org.proxyId,
    values: org.values,
    locked_fields: org.locked,
    block_user_connections: org.blockUserConnections,
    overrides: overrides.map((o) => ({
      spaceId: o.spaceId,
      ...(o.modelId !== undefined ? { modelId: o.modelId } : {}),
      ...(o.generationConfig !== undefined ? { generation_config: o.generationConfig } : {}),
      ...(o.proxyId !== undefined ? { proxyId: o.proxyId } : {}),
      ...(o.values !== undefined ? { values: o.values } : {}),
      ...(o.locked !== undefined ? { locked_fields: o.locked } : {}),
      ...(o.blockUserConnections ? { block_user_connections: true } : {}),
    })),
  });
}

/**
 * The input document the write stores, validated as the space's `PUT …/input-settings` does
 * against the definition agents run for people who do not edit them: the latest published
 * version, the draft when nothing is published. `undefined` when the body names neither member.
 */
async function validatedInputSettings(
  orgId: string,
  agentId: string,
  body: OrgPackageSettingsPatch,
  stored: PackageSettingValues,
): Promise<{ values: Record<string, unknown>; locked: string[] } | undefined> {
  if (body.values === undefined && body.locked_fields === undefined) return undefined;
  const loaded = await getPackage(agentId, orgId);
  if (!loaded) throw notFound(`Package '${agentId}' not found`);
  const selector =
    loaded.source === "system" || (await getLatestVersionId(agentId))
      ? VERSION_SELECTOR_PUBLISHED
      : VERSION_SELECTOR_DRAFT;
  const { agent } = await resolveAgentRunManifest(loaded, selector);
  const schema = asJSONSchemaObject(
    agent.manifest.input?.schema ?? { type: "object" as const, properties: {} },
  );

  // A key naming no declared property is invisible and un-removable in the editor: prune it.
  const declared = new Set(Object.keys(schema.properties ?? {}));
  const values = Object.fromEntries(
    Object.entries(body.values ?? stored.values).filter(([key]) => declared.has(key)),
  );
  const locked = body.locked_fields ?? stored.locked;

  const validation = validateAgainstSchema(values, { ...schema, required: [] });
  if (!validation.valid) {
    throw validationFailed(
      validation.errors.map((e) => ({
        field: e.field ? `values.${e.field}` : "values",
        code: "invalid_input",
        title: "Invalid Input",
        message: e.message,
      })),
    );
  }
  // A required field locked with neither an author default nor an organization value behind it
  // would be invisible and unsatisfiable in every space.
  assertLockedFieldsSatisfiable(schema, locked, values);
  return { values, locked };
}

export function createOrgPackageSettingsRouter() {
  const router = new Hono<AppEnv>();
  const packageIdOf = (c: Context<AppEnv>) => `${c.req.param("scope")!}/${c.req.param("name")!}`;

  router.get("/:scope{@[^/]+}/:name/settings", async (c) => {
    const pkg = await assertOrgSettingsAccess(c, packageIdOf(c));
    return respondSettings(c, pkg, await getOrgPackageSettings(c.get("orgId"), pkg.id));
  });

  router.patch("/:scope{@[^/]+}/:name/settings", async (c) => {
    const pkg = await assertOrgSettingsAccess(c, packageIdOf(c));
    const { orgId } = getOrgScope(c);
    const body = await readJsonBody(c, orgPackageSettingsPatchSchema);
    assertFieldsApply(pkg.type, body);

    const before = await getOrgPackageSettings(orgId, pkg.id);
    const generationConfig = await settleGenerationConfig({
      orgId,
      packageId: pkg.id,
      modelId: body.modelId,
      generation: body.generation_config,
      stored: { modelId: before.modelId, generationConfig: before.generationConfig },
      param: "generation_config",
    });
    const inputSettings =
      pkg.type === "agent" ? await validatedInputSettings(orgId, pkg.id, body, before) : undefined;

    // Locking a field takes it out of every space's schedules in the same transaction: a schedule
    // that froze it would otherwise fail `locked_input_field` at every fire.
    await db.transaction(async (tx) => {
      await updateOrgPackageSettings(
        orgId,
        pkg.id,
        {
          ...(body.modelId !== undefined ? { modelId: body.modelId } : {}),
          ...(generationConfig !== undefined ? { generationConfig } : {}),
          ...(body.proxyId !== undefined ? { proxyId: body.proxyId } : {}),
          ...(inputSettings ? { inputSettings } : {}),
          ...(body.block_user_connections !== undefined
            ? { blockUserConnections: body.block_user_connections }
            : {}),
        },
        { tx },
      );
      if (inputSettings)
        await dropLockedFieldsFromSchedules(tx, { orgId }, pkg.id, inputSettings.locked);
    });

    const after = await getOrgPackageSettings(orgId, pkg.id);
    const diff = auditDiff({
      modelId: [before.modelId, after.modelId],
      generationConfig: [before.generationConfig, after.generationConfig],
      proxyId: [before.proxyId, after.proxyId],
      values: [before.values, after.values],
      locked: [before.locked, after.locked],
      blockUserConnections: [before.blockUserConnections, after.blockUserConnections],
    });
    if (diff) {
      await recordAuditFromContext(c, {
        action: "package.org_settings.updated",
        resourceType: "package",
        resourceId: pkg.id,
        before: diff.before,
        after: diff.after,
      });
    }
    return respondSettings(c, pkg, after);
  });

  return router;
}
