// SPDX-License-Identifier: Apache-2.0

/**
 * Org-level OAuth clients, inherited by every space, and the organization's tool policy, holding
 * in every space; handlers shared with `routes/integrations.ts`.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { scopeTokenSchema } from "@appstrate/core/integration";
import { listResponse } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { getActor } from "../lib/actor.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import {
  loadManifestOrThrow,
  setOrgDefaultClientEnforcement,
  setOrgDefaultIntegrationClient,
} from "../services/integration-connections.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import {
  auditedScopeSet,
  createScopeSet,
  deleteScopeSet,
  listScopeSets,
  updateScopeSet,
} from "../services/integration-scope-sets.ts";
import {
  clientList,
  oauthClientHandlers,
  setOrgDefaultClientSchema,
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

export const defaultClientEnforcementSchema = z.object({ enforced: z.boolean() }).strict();

/** An empty description is no description. */
const descriptionOrNull = (value: string | null | undefined) => value || null;

export function createOrgIntegrationsRouter() {
  const router = new Hono<AppEnv>();
  const packageIdOf = (c: Context<AppEnv>) => `${c.req.param("scope")!}/${c.req.param("name")!}`;
  const clients = oauthClientHandlers(getOrgScope, packageIdOf, async (c, packageId, authKey) => {
    const body = await readJsonBody(c, setOrgDefaultClientSchema);
    await setOrgDefaultIntegrationClient(getOrgScope(c), packageId, authKey, body.client_ref);
  });
  const configure = requirePermission("org-integrations", "configure");
  router.get("/:scope{@[^/]+}/:name/auths/:authKey/clients", configure, clients.list);
  router.put("/:scope{@[^/]+}/:name/auths/:authKey/default-client", configure, clients.setDefault);
  router.put(
    "/:scope{@[^/]+}/:name/auths/:authKey/default-client/enforcement",
    configure,
    async (c) => {
      const packageId = packageIdOf(c);
      const authKey = c.req.param("authKey")!;
      const body = await readJsonBody(c, defaultClientEnforcementSchema);
      const scope = getOrgScope(c);
      await setOrgDefaultClientEnforcement(scope, packageId, authKey, body.enforced);
      const list = await clientList(c, scope, packageId, authKey);
      await recordAuditFromContext(c, {
        action: "integration.default_client.enforcement_set",
        resourceType: "integration",
        resourceId: `${packageId}#${authKey}`,
        after: { enforced: body.enforced, clientRef: list.org_default_ref },
      });
      return c.json(list);
    },
  );
  router.post("/:scope{@[^/]+}/:name/auths/:authKey/oauth-clients", configure, clients.create);
  router.patch("/:scope{@[^/]+}/:name/oauth-clients/:clientId", configure, clients.update);
  // Also deletes every connection the client minted in any space of the org.
  router.delete("/:scope{@[^/]+}/:name/oauth-clients/:clientId", configure, clients.remove);

  const scopeSetsPath = "/:scope{@[^/]+}/:name/auths/:authKey/scope-sets";
  router.get(scopeSetsPath, configure, async (c) => {
    const authKey = c.req.param("authKey")!;
    return c.json(listResponse(await listScopeSets(getOrgScope(c), packageIdOf(c), authKey)));
  });
  router.post(scopeSetsPath, configure, async (c) => {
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
  router.patch("/:scope{@[^/]+}/:name/scope-sets/:scopeSetId", configure, async (c) => {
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
  router.delete("/:scope{@[^/]+}/:name/scope-sets/:scopeSetId", configure, async (c) => {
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
  const write = toolPolicyWriteGuards(configure);
  const path = "/:scope{@[^/]+}/:name/tool-policy";
  router.get(path, configure, toolPolicy.read);
  router.post(`${path}/approvals`, ...write, toolPolicy.approve);
  router.delete(`${path}/approvals/:toolName`, ...write, toolPolicy.revoke);
  router.post(`${path}/blocks`, ...write, toolPolicy.block);
  router.delete(`${path}/blocks/:toolName`, ...write, toolPolicy.unblock);
  return router;
}
