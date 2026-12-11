// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's view of the OAuth clients (every client, its default), the organization's
 * tool policy and its admin pins, holding in every (team) space; handlers shared with
 * `routes/integrations.ts`.
 */

import { Hono, type Context } from "hono";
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
import { recordAuditFromContext } from "../services/audit.ts";
import { removeScheduleJobs } from "../services/scheduler.ts";
import { pinAuditResourceId } from "../services/integration-pins-service.ts";
import {
  deleteOrgIntegrationPin,
  listOrgIntegrationPins,
  upsertOrgIntegrationPin,
} from "../services/org-integration-pins-service.ts";
import { loadConfigurable } from "./org-packages.ts";
import { readablePackageIds } from "../lib/package-access.ts";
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
  setOrgDefaultClientSchema,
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

  const pinsPath = "/:scope{@[^/]+}/:name/pins";
  const pinPath = `${pinsPath}/:agentPackageId{@[^/]+/[^/]+}`;
  // Read as `GET /api/org-packages/…/settings` reads, from the caller's team spaces only (where an
  // org pin is in force), and naming only the agents the caller reads.
  router.get(pinsPath, requireAnyCeiling(["integrations:read"]), async (c) => {
    const { orgId } = getOrgScope(c);
    const integration = await loadConfigurable(c, packageIdOf(c), { teamSpacesOnly: true });
    if (integration.type !== "integration") {
      throw notFound(`Integration '${integration.id}' not found`);
    }
    const agentPackageId = c.req.query("agent_package_id");
    const listing = await listOrgIntegrationPins(
      orgId,
      integration.id,
      integration.visibleSpaces,
      agentPackageId || undefined,
    );
    const readable = await readablePackageIds(
      c,
      "agent",
      listing.pins.map((pin) => pin.agent_package_id),
    );
    return c.json({
      ...listing,
      pins: listing.pins.filter((pin) => readable.has(pin.agent_package_id)),
    });
  });
  router.put(pinPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    const agentPackageId = c.req.param("agentPackageId")!;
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
        level: "organization",
        connectionIds: pin.connection_ids,
        allowAdditionalConnections: pin.allow_additional_connections,
        memberPinsCleared,
      },
    });
    return c.json({ ...pin, member_pins_cleared: memberPinsCleared.length });
  });
  router.delete(pinPath, configure, orgWide, async (c) => {
    const { orgId } = getOrgScope(c);
    const integrationId = packageIdOf(c);
    const agentPackageId = c.req.param("agentPackageId")!;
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
          level: "organization",
          memberPinsCleared,
          ...(disabledScheduleIds.length > 0 ? { disabledScheduleIds } : {}),
        },
      });
    }
    return c.json({
      member_pins_cleared: memberPinsCleared.length,
      schedules_disabled_count: disabledScheduleIds.length,
    });
  });
  return router;
}
