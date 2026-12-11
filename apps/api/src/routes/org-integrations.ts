// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's view of the OAuth clients (every client, its default), the organization's
 * tool policy, its admin pins and its default connection sets, holding in every (team) space, and
 * the resets of team spaces to the latter two; handlers shared with `routes/integrations.ts`.
 */

import { Hono, type Context } from "hono";
import type { AuditPayload } from "@appstrate/core/module";
import { z } from "zod";
import { scopeTokenSchema } from "@appstrate/core/integration";
import { listResponse } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { getActor } from "../lib/actor.ts";
import { requireAnyCeiling, requirePermission } from "../middleware/require-permission.ts";
import { notFound } from "../lib/errors.ts";
import { requireOrgWideCredential } from "../middleware/require-org-wide-credential.ts";
import { loadManifestOrThrow } from "../services/integration-connections.ts";
import { setOrgDefaultIntegrationClient } from "../services/oauth-clients.ts";
import { recordAuditFromContext, recordAuditsFromContext } from "../services/audit.ts";
import { removeScheduleJobs } from "../services/scheduler.ts";
import {
  pinAuditResourceId,
  removeOwnAdminPin,
  resetSpaces,
  type SpaceReset,
} from "../services/integration-pins-service.ts";
import { removeOwnDefault } from "../services/integration-org-defaults-service.ts";
import {
  deleteOrgIntegrationPin,
  readOrgIntegrationPin,
  upsertOrgIntegrationPin,
} from "../services/org-integration-pins-service.ts";
import {
  deleteOrgIntegrationDefault,
  readOrgIntegrationDefault,
  upsertOrgIntegrationDefault,
} from "../services/org-integration-defaults-service.ts";
import { assertResettable, loadConfigurable, resetSpaceIdsSchema } from "./org-packages.ts";
import { assertCatalogPackageRead } from "../lib/package-access.ts";
import {
  auditedScopeSet,
  createScopeSet,
  deleteScopeSet,
  listScopeSets,
  updateScopeSet,
} from "../services/integration-scope-sets.ts";
import {
  clientCaller,
  oauthClientListHandlers,
  orgDefaultAudit,
  setOrgDefaultClientSchema,
  setOrgDefaultSchema,
  setPinSchema,
  toolPolicyHandlers,
  toolPolicyWriteGuards,
} from "./integrations.ts";

const scopeSetNameSchema = z.string().trim().min(1).max(80);
const scopeSetDescriptionSchema = z.string().trim().max(300);
const scopeSetScopesSchema = z
  .array(scopeTokenSchema)
  .min(1)
  .refine((scopes) => new Set(scopes).size === scopes.length, {
    message: "scopes must not contain duplicates",
  });

export const scopeSetCreateSchema = z
  .object({
    name: scopeSetNameSchema,
    description: scopeSetDescriptionSchema.optional(),
    scopes: scopeSetScopesSchema,
  })
  .strict();

export const scopeSetUpdateSchema = z
  .object({
    name: scopeSetNameSchema.optional(),
    description: scopeSetDescriptionSchema.nullable().optional(),
    scopes: scopeSetScopesSchema.optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "Set at least one of name, description, scopes",
  });

/** Body of a reset of team spaces to the organization's admin pin or default. */
export const orgIntegrationResetSchema = z.object({ space_ids: resetSpaceIdsSchema }).strict();

/** An empty description is no description. */
const descriptionOrNull = (value: string | null | undefined) => value || null;

export function createOrgIntegrationsRouter() {
  const router = new Hono<AppEnv>();
  const packageIdOf = (c: Context<AppEnv>) => `${c.req.param("scope")!}/${c.req.param("name")!}`;
  const clients = oauthClientListHandlers(
    getOrgScope,
    packageIdOf,
    async (c, packageId, authKey) => {
      const body = await readJsonBody(c, setOrgDefaultClientSchema);
      const { seen } = await clientCaller(c);
      await setOrgDefaultIntegrationClient(
        getOrgScope(c),
        packageId,
        authKey,
        body.client_ref,
        seen,
      );
    },
  );
  const configure = requirePermission("org-integrations", "configure");
  // Every write of this router governs every space.
  const orgWide = requireOrgWideCredential();
  router.get("/:scope{@[^/]+}/:name/auths/:authKey/clients", configure, clients.list);
  router.put(
    "/:scope{@[^/]+}/:name/auths/:authKey/default-client",
    configure,
    orgWide,
    clients.setDefault,
  );

  const scopeSetsPath = "/:scope{@[^/]+}/:name/auths/:authKey/scope-sets";
  router.get(scopeSetsPath, configure, async (c) => {
    const authKey = c.req.param("authKey")!;
    return c.json(listResponse(await listScopeSets(getOrgScope(c), packageIdOf(c), authKey)));
  });
  router.post(scopeSetsPath, configure, orgWide, async (c) => {
    const packageId = packageIdOf(c);
    const authKey = c.req.param("authKey")!;
    const body = await readJsonBody(c, scopeSetCreateSchema);
    const set = await createScopeSet(
      getOrgScope(c),
      packageId,
      authKey,
      c.get("user")?.id ?? null,
      {
        name: body.name,
        description: descriptionOrNull(body.description),
        scopes: body.scopes,
      },
    );
    await recordAuditFromContext(c, {
      action: "integration.scope_set.created",
      resourceType: "integration_scope_set",
      resourceId: set.id,
      after: { packageId, ...auditedScopeSet(set) },
    });
    return c.json(set, 201);
  });
  router.patch("/:scope{@[^/]+}/:name/scope-sets/:scopeSetId", configure, orgWide, async (c) => {
    const packageId = packageIdOf(c);
    const scopeSetId = c.req.param("scopeSetId")!;
    const body = await readJsonBody(c, scopeSetUpdateSchema);
    const { previous, updated } = await updateScopeSet(getOrgScope(c), packageId, scopeSetId, {
      name: body.name,
      description: body.description === undefined ? undefined : descriptionOrNull(body.description),
      scopes: body.scopes,
    });
    await recordAuditFromContext(c, {
      action: "integration.scope_set.updated",
      resourceType: "integration_scope_set",
      resourceId: scopeSetId,
      before: auditedScopeSet(previous),
      after: { packageId, ...auditedScopeSet(updated) },
    });
    return c.json(updated);
  });
  router.delete("/:scope{@[^/]+}/:name/scope-sets/:scopeSetId", configure, orgWide, async (c) => {
    const packageId = packageIdOf(c);
    const scopeSetId = c.req.param("scopeSetId")!;
    const removed = await deleteScopeSet(getOrgScope(c), packageId, scopeSetId);
    await recordAuditFromContext(c, {
      action: "integration.scope_set.deleted",
      resourceType: "integration_scope_set",
      resourceId: scopeSetId,
      before: { packageId, ...auditedScopeSet(removed) },
    });
    return c.body(null, 204);
  });

  const toolPolicy = toolPolicyHandlers(async (c) => {
    const { orgId } = getOrgScope(c);
    const packageId = packageIdOf(c);
    // 404 a package that is not an integration of the organization before any write.
    await loadManifestOrThrow({ orgId }, packageId);
    return { level: { orgId, spaceId: null }, packageId, actor: getActor(c) };
  });
  const write = [...toolPolicyWriteGuards(configure), orgWide] as const;
  const path = "/:scope{@[^/]+}/:name/tool-policy";
  router.get(path, configure, toolPolicy.read);
  router.post(`${path}/approvals`, ...write, toolPolicy.approve);
  router.delete(`${path}/approvals/:toolName`, ...write, toolPolicy.revoke);
  router.delete(`${path}/approvals/:toolName/:fingerprint`, ...write, toolPolicy.revoke);
  router.post(`${path}/blocks`, ...write, toolPolicy.block);
  router.delete(`${path}/blocks/:toolName`, ...write, toolPolicy.unblock);

  const pinPath = "/:scope{@[^/]+}/:name/pins/:agentPackageId{@[^/]+/[^/]+}";
  /** 404 an agent the caller does not read, as an unknown id, before any read or write. */
  const readableAgent = async (c: Context<AppEnv>) => {
    const agentPackageId = c.req.param("agentPackageId")!;
    const agent = await assertCatalogPackageRead(c, agentPackageId);
    if (agent.type !== "agent") throw notFound(`Package '${agentPackageId}' not found`);
    return agentPackageId;
  };
  /**
   * The integration as `GET /api/org-packages/…/settings` reads it, from the caller's team spaces
   * only (where an organization pin or default is in force), with the spaces it sees there.
   */
  const configurableIntegration = async (c: Context<AppEnv>) => {
    const integration = await loadConfigurable(c, packageIdOf(c), { teamSpacesOnly: true });
    if (integration.type !== "integration") {
      throw notFound(`Integration '${integration.id}' not found`);
    }
    return integration;
  };
  /** The audits of a reset: the space door's removal, once per space it removed something in. */
  const recordResets = <P>(
    c: Context<AppEnv>,
    written: SpaceReset<P>[],
    audit: { action: string; resourceType: string; resourceId: string },
    before: (previous: P) => AuditPayload | null,
  ) =>
    recordAuditsFromContext(
      c,
      written.map((space) => ({
        ...audit,
        before: before(space.previous),
        after: {
          memberPinsCleared: space.memberPinsCleared,
          ...(space.disabledScheduleIds.length > 0
            ? { disabledScheduleIds: space.disabledScheduleIds }
            : {}),
        },
        spaceIdOverride: space.spaceId,
      })),
    );
  const resetGuard = requireAnyCeiling(["integrations:configure"]);
  const disabledCount = (written: SpaceReset<unknown>[]) =>
    written.reduce((sum, space) => sum + space.disabledScheduleIds.length, 0);

  router.get(pinPath, requireAnyCeiling(["integrations:read"]), async (c) => {
    const { orgId } = getOrgScope(c);
    const integration = await configurableIntegration(c);
    const agentPackageId = await readableAgent(c);
    return c.json(
      await readOrgIntegrationPin(orgId, agentPackageId, integration.id, integration.visibleSpaces),
    );
  });
  router.put(pinPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    const agentPackageId = await readableAgent(c);
    await loadManifestOrThrow({ orgId }, integrationId);
    const body = await readJsonBody(c, setPinSchema);
    const { previous, pin, memberPinsCleared } = await upsertOrgIntegrationPin(
      orgId,
      agentPackageId,
      integrationId,
      {
        connectionIds: body.connection_ids,
        allowAdditionalConnections: body.allow_additional_connections,
      },
    );
    await recordAuditFromContext(c, {
      action: "integration.pin.upserted",
      resourceType: "integration_pin",
      resourceId: pinAuditResourceId(agentPackageId, integrationId),
      before: previous,
      after: {
        connectionIds: pin.connection_ids,
        allowAdditionalConnections: pin.allow_additional_connections,
        memberPinsCleared,
      },
    });
    return c.json(pin);
  });
  router.delete(pinPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    const agentPackageId = await readableAgent(c);
    await loadManifestOrThrow({ orgId }, integrationId);
    const { previous, memberPinsCleared, disabledScheduleIds } = await deleteOrgIntegrationPin(
      orgId,
      agentPackageId,
      integrationId,
    );
    await removeScheduleJobs(disabledScheduleIds);
    if (previous) {
      await recordAuditFromContext(c, {
        action: "integration.pin.deleted",
        resourceType: "integration_pin",
        resourceId: pinAuditResourceId(agentPackageId, integrationId),
        before: previous,
        after: {
          memberPinsCleared,
          ...(disabledScheduleIds.length > 0 ? { disabledScheduleIds } : {}),
        },
      });
    }
    return c.json({ schedules_disabled_count: disabledScheduleIds.length });
  });
  // Decided per named space in the handler, as `POST /api/org-packages/…/settings/reset`: the space
  // door's `integrations:configure` there.
  router.post(`${pinPath}/reset`, resetGuard, async (c) => {
    const { orgId } = getOrgScope(c);
    const integration = await configurableIntegration(c);
    const agentPackageId = await readableAgent(c);
    const body = await readJsonBody(c, orgIntegrationResetSchema);
    assertResettable(c, integration.visibleSpaces, body.space_ids, "integrations:configure");
    const written = await resetSpaces(body.space_ids, integration.id, (tx, spaceId) =>
      removeOwnAdminPin(tx, { orgId, spaceId }, agentPackageId, integration.id),
    );
    await removeScheduleJobs(written.flatMap((space) => space.disabledScheduleIds));
    await recordResets(
      c,
      written,
      {
        action: "integration.pin.deleted",
        resourceType: "integration_pin",
        resourceId: pinAuditResourceId(agentPackageId, integration.id),
      },
      (previous) => previous,
    );
    return c.json({
      ...(await readOrgIntegrationPin(
        orgId,
        agentPackageId,
        integration.id,
        integration.visibleSpaces,
      )),
      schedules_disabled_count: disabledCount(written),
    });
  });

  const defaultPath = "/:scope{@[^/]+}/:name/default";
  const defaultAudit = (c: Context<AppEnv>) => ({
    resourceType: "integration_org_default",
    resourceId: packageIdOf(c),
  });
  router.get(defaultPath, requireAnyCeiling(["integrations:read"]), async (c) => {
    const { orgId } = getOrgScope(c);
    const integration = await configurableIntegration(c);
    return c.json(
      await readOrgIntegrationDefault(orgId, integration.id, integration.visibleSpaces),
    );
  });
  router.put(defaultPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    await loadManifestOrThrow({ orgId }, integrationId);
    const body = await readJsonBody(c, setOrgDefaultSchema);
    const { previous, orgDefault, memberPinsCleared, disabledScheduleIds } =
      await upsertOrgIntegrationDefault(orgId, integrationId, {
        connectionIds: body.connection_ids,
        enforce: body.enforce,
      });
    await removeScheduleJobs(disabledScheduleIds);
    await recordAuditFromContext(c, {
      ...defaultAudit(c),
      action: "integration.org_default.upserted",
      before: previous,
      after: {
        ...orgDefaultAudit(orgDefault),
        memberPinsCleared,
        ...(disabledScheduleIds.length > 0 ? { disabledScheduleIds } : {}),
      },
    });
    return c.json({ ...orgDefault, schedules_disabled_count: disabledScheduleIds.length });
  });
  router.delete(defaultPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    await loadManifestOrThrow({ orgId }, integrationId);
    const { previous, memberPinsCleared, disabledScheduleIds } = await deleteOrgIntegrationDefault(
      orgId,
      integrationId,
    );
    await removeScheduleJobs(disabledScheduleIds);
    if (previous) {
      await recordAuditFromContext(c, {
        ...defaultAudit(c),
        action: "integration.org_default.deleted",
        before: previous,
        after: {
          memberPinsCleared,
          ...(disabledScheduleIds.length > 0 ? { disabledScheduleIds } : {}),
        },
      });
    }
    return c.json({ schedules_disabled_count: disabledScheduleIds.length });
  });
  // Decided per named space in the handler, as the pin's reset.
  router.post(`${defaultPath}/reset`, resetGuard, async (c) => {
    const { orgId } = getOrgScope(c);
    const integration = await configurableIntegration(c);
    const body = await readJsonBody(c, orgIntegrationResetSchema);
    assertResettable(c, integration.visibleSpaces, body.space_ids, "integrations:configure");
    const written = await resetSpaces(body.space_ids, integration.id, (tx, spaceId) =>
      removeOwnDefault(tx, { orgId, spaceId }, integration.id),
    );
    await removeScheduleJobs(written.flatMap((space) => space.disabledScheduleIds));
    await recordResets(
      c,
      written,
      { ...defaultAudit(c), action: "integration.org_default.deleted" },
      orgDefaultAudit,
    );
    return c.json({
      ...(await readOrgIntegrationDefault(orgId, integration.id, integration.visibleSpaces)),
      schedules_disabled_count: disabledCount(written),
    });
  });
  return router;
}
