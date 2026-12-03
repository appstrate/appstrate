// SPDX-License-Identifier: Apache-2.0

/**
 * Org-level OAuth clients, inherited by every space, and the organization's tool policy, holding
 * in every space; handlers shared with `routes/integrations.ts`.
 */

import { Hono, type Context } from "hono";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { getActor } from "../lib/actor.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import {
  loadManifestOrThrow,
  setOrgDefaultIntegrationClient,
} from "../services/integration-connections.ts";
import {
  oauthClientHandlers,
  setOrgDefaultClientSchema,
  toolPolicyHandlers,
  toolPolicyWriteGuards,
} from "./integrations.ts";

export function createOrgIntegrationsRouter() {
  const router = new Hono<AppEnv>();
  const packageIdOf = (c: Context<AppEnv>) => `${c.req.param("scope")!}/${c.req.param("name")!}`;
  const clients = oauthClientHandlers(getOrgScope, packageIdOf, async (c, packageId, authKey) => {
    const org = getOrgScope(c);
    const body = await readJsonBody(c, setOrgDefaultClientSchema);
    await setOrgDefaultIntegrationClient(org, packageId, authKey, body.client_ref);
    return org;
  });
  const configure = requirePermission("org-integrations", "configure");
  router.get("/:scope{@[^/]+}/:name/auths/:authKey/clients", configure, clients.list);
  router.put("/:scope{@[^/]+}/:name/auths/:authKey/default-client", configure, clients.setDefault);
  router.post("/:scope{@[^/]+}/:name/auths/:authKey/oauth-clients", configure, clients.create);
  router.patch("/:scope{@[^/]+}/:name/oauth-clients/:clientId", configure, clients.update);
  // Also deletes every connection the client minted in any space of the org.
  router.delete("/:scope{@[^/]+}/:name/oauth-clients/:clientId", configure, clients.remove);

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
