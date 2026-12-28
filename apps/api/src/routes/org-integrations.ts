// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's view of the OAuth clients (every client, its default), the organization's
 * tool policy (the only level that approves a tool, and its rule for the tools nobody decided on
 * yet), its admin pins and its default connection sets, holding in every (team) space, and the
 * resets of spaces to the organization's client and of team spaces to the latter two; handlers
 * shared with `routes/integrations.ts`.
 */

import { Hono, type Context, type Next } from "hono";
import type { AuditPayload } from "@appstrate/core/module";
import { z } from "zod";
import { scopeTokenSchema } from "@appstrate/core/integration";
import { listResponse } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import type { AppEnv } from "../types/index.ts";
import { getOrgScope } from "../lib/scope.ts";
import { getActor } from "../lib/actor.ts";
import {
  permissionDenied,
  requireAnyCeiling,
  requirePermission,
} from "../middleware/require-permission.ts";
import { invalidRequest, notFound } from "../lib/errors.ts";
import { requireOrgWideCredential } from "../middleware/require-org-wide-credential.ts";
import { loadManifestOrThrow } from "../services/integration-connections.ts";
import {
  resetSpaceDefaultClients,
  setOrgDefaultClientEnforcement,
  setOrgDefaultIntegrationClient,
} from "../services/oauth-clients.ts";
import { recordAuditFromContext, recordAuditsFromContext } from "../services/audit.ts";
import { removeScheduleJobs } from "../services/scheduler.ts";
import { pinAuditResourceId, removeOwnAdminPin } from "../services/integration-pins-service.ts";
import { resetSpaces, type GovernanceChange } from "../services/governance-levels.ts";
import { overridesAmong, type VisibleSpace } from "../services/org-package-settings.ts";
import type { Tx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { removeOwnDefault } from "../services/space-integration-defaults-service.ts";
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
import { assertPackageContentRead, mayDecideTools } from "../lib/package-access.ts";
import { TOOL_ADMISSIONS } from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { observedToolNameSchema, toolFingerprintSchema } from "@appstrate/core/sidecar-types";
import {
  approveTools,
  readSpaceToolBlocks,
  revokeToolApproval,
  unblockToolInSpaces,
} from "../services/integration-tool-policy.ts";
import { setToolAdmission } from "../services/integration-tool-admission.ts";
import {
  auditedScopeSet,
  createScopeSet,
  deleteScopeSet,
  listScopeSets,
  updateScopeSet,
} from "../services/integration-scope-sets.ts";
import {
  auditToolPolicy,
  clientCaller,
  clientList,
  governanceEffectAudit,
  oauthClientListHandlers,
  integrationDefaultAudit,
  setOrgDefaultClientSchema,
  setIntegrationDefaultSchema,
  setPinSchema,
  toolNameParam,
  toolPolicyHandlers,
  toolPolicyWriteGuards,
} from "./integrations.ts";
import { agentWriter } from "../services/assistant/lock.ts";

const scopeSetNameSchema = z.string().overwrite(toPgSafe).trim().min(1).max(80);
const scopeSetDescriptionSchema = z.string().overwrite(toPgSafe).trim().max(300);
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

/** Body of `PUT …/tool-policy/admission`: the rule, whole. */
export const setToolAdmissionSchema = z
  .object({ tool_admission: z.enum(TOOL_ADMISSIONS) })
  .strict();

export const approveToolsSchema = z
  .object({
    tools: z
      .array(
        z.object({ name: observedToolNameSchema, fingerprint: toolFingerprintSchema }).strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

/** Body of `PUT …/default-client/enforcement`: the whole state of the enforcement. */
export const defaultClientEnforcementSchema = z.object({ enforced: z.boolean() }).strict();

/** Body of a reset of spaces to the organization's level: its admin pin, default or OAuth client. */
export const orgIntegrationResetSchema = z.object({ space_ids: resetSpaceIdsSchema }).strict();

/** An empty description is no description. */
const descriptionOrNull = (value: string | null | undefined) => value || null;

/**
 * The tools the spaces of `seen` block on their own, by tool name, each with those spaces by name,
 * who blocked and when: `GET …/tool-policy/space-blocks`, and its reset's answer.
 */
async function spaceBlocksRead(orgId: string, packageId: string, seen: readonly VisibleSpace[]) {
  const blocks = await readSpaceToolBlocks(orgId, packageId);
  const byTool = new Map<string, typeof blocks>();
  for (const block of blocks)
    byTool.set(block.toolName, [...(byTool.get(block.toolName) ?? []), block]);
  const tools = [...byTool.keys()].sort(codeUnitOrder).flatMap((toolName) => {
    const spaces = overridesAmong(seen, byTool.get(toolName)!, (block) => ({
      blocked_by: block.blockedBy,
      blocked_at: block.blockedAt.toISOString(),
    }));
    return spaces.length > 0 ? [{ tool_name: toolName, spaces }] : [];
  });
  return { tools };
}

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
  router.put(
    "/:scope{@[^/]+}/:name/auths/:authKey/default-client/enforcement",
    configure,
    orgWide,
    async (c) => {
      const packageId = packageIdOf(c);
      const authKey = c.req.param("authKey")!;
      const body = await readJsonBody(c, defaultClientEnforcementSchema);
      const scope = getOrgScope(c);
      const { seen } = await clientCaller(c);
      await setOrgDefaultClientEnforcement(scope, packageId, authKey, body.enforced, seen);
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
  /**
   * Drops the named spaces' own choice of a default client, decided per space on its
   * `integrations:configure` (the whole request or nothing, as the other resets), each audited as
   * that space's door audits it. The answer is the list it changed, as the other resets'. A
   * credential confined to a space drops its space's choice at that space's own door.
   */
  router.post(
    "/:scope{@[^/]+}/:name/auths/:authKey/default-client/reset",
    configure,
    orgWide,
    async (c) => {
      const packageId = packageIdOf(c);
      const authKey = c.req.param("authKey")!;
      const body = await readJsonBody(c, orgIntegrationResetSchema);
      const scope = getOrgScope(c);
      const { seen, spaces } = await clientCaller(c);
      assertResettable(c, spaces, body.space_ids, "integrations:configure");
      const reset = await resetSpaceDefaultClients(scope, packageId, authKey, body.space_ids, seen);
      await recordAuditsFromContext(
        c,
        reset.map((spaceId) => ({
          action: "integration.default_client.set",
          resourceType: "integration",
          resourceId: `${packageId}#${authKey}`,
          after: { clientRef: null, level: "space" },
          spaceIdOverride: spaceId,
        })),
      );
      return c.json(await clientList(c, scope, packageId, authKey));
    },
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

  const toolPolicyTarget = async (c: Context<AppEnv>) => {
    const { orgId } = getOrgScope(c);
    const packageId = packageIdOf(c);
    // 404 a package that is not an integration of the organization before any write.
    const manifest = await loadManifestOrThrow({ orgId }, packageId);
    return { level: { orgId, spaceId: null }, packageId, actor: getActor(c), manifest };
  };
  const toolPolicy = toolPolicyHandlers(toolPolicyTarget);
  // The ceiling half caps a delegated credential before the home is read.
  const decideTools = [
    requireAnyCeiling(["org-integrations:configure", "integrations:write"]),
    async (c: Context<AppEnv>, next: Next): Promise<void> => {
      if (await mayDecideTools(c, packageIdOf(c))) return next();
      throw permissionDenied(c, "org-integrations:configure|integrations:write");
    },
  ] as const;
  const write = [...toolPolicyWriteGuards(...decideTools), orgWide] as const;
  const path = "/:scope{@[^/]+}/:name/tool-policy";
  router.get(path, ...decideTools, toolPolicy.read);
  router.put(`${path}/admission`, ...write, async (c) => {
    const { level, packageId, manifest } = await toolPolicyTarget(c);
    const body = await readJsonBody(c, setToolAdmissionSchema);
    await setToolAdmission(c, { orgId: level.orgId, packageId, manifest }, body.tool_admission);
    return c.json({ tool_admission: body.tool_admission });
  });
  router.post(`${path}/approvals`, ...write, async (c) => {
    const target = await toolPolicyTarget(c);
    const body = await readJsonBody(c, approveToolsSchema);
    const approved = await approveTools(target, body.tools, c.get("user")!.id);
    await auditToolPolicy(c, target, "integration.tool.approved", approved);
    return c.body(null, 204);
  });
  /** Withdraws every approved definition of the tool, or the one `:fingerprint` names. */
  const revoke = async (c: Context<AppEnv>) => {
    const target = await toolPolicyTarget(c);
    const fingerprint = toolFingerprintSchema.optional().safeParse(c.req.param("fingerprint"));
    if (!fingerprint.success)
      throw invalidRequest("fingerprint is not a fingerprint", "fingerprint");
    const revoked = await revokeToolApproval(
      target,
      target.manifest,
      toolNameParam(c),
      fingerprint.data,
    );
    await auditToolPolicy(c, target, "integration.tool.approval_revoked", revoked);
    return c.body(null, 204);
  };
  router.delete(`${path}/approvals/:toolName`, ...write, revoke);
  router.delete(`${path}/approvals/:toolName/:fingerprint`, ...write, revoke);
  router.post(`${path}/blocks`, ...write, toolPolicy.block);
  router.delete(`${path}/blocks/:toolName`, ...write, toolPolicy.unblock);
  /**
   * Each tool the team spaces the reader sees block on their own, with those spaces: what
   * « Tous les espaces » shows beside the organization's status of each tool.
   */
  router.get(`${path}/space-blocks`, requireAnyCeiling(["integrations:read"]), async (c) => {
    const { orgId } = getOrgScope(c);
    const { id: packageId, visibleSpaces } = await configurableIntegration(c);
    return c.json(await spaceBlocksRead(orgId, packageId, visibleSpaces));
  });
  /**
   * Lifts the named spaces' own block of the tool, decided per space on its
   * `integrations:configure` (the whole request or nothing, as the other resets), each audited as
   * that space's door audits it. The answer is the read it changed, as the other resets'.
   */
  router.post(
    `${path}/space-blocks/:toolName/reset`,
    ...toolPolicyWriteGuards(requireAnyCeiling(["integrations:configure"])),
    async (c) => {
      const { orgId } = getOrgScope(c);
      const toolName = toolNameParam(c);
      const body = await readJsonBody(c, orgIntegrationResetSchema);
      const { id: packageId, visibleSpaces } = await configurableIntegration(c);
      assertResettable(c, visibleSpaces, body.space_ids, "integrations:configure");
      const lifted = await unblockToolInSpaces(orgId, packageId, toolName, body.space_ids);
      for (const spaceId of lifted) {
        await auditToolPolicy(
          c,
          { level: { orgId, spaceId }, packageId },
          "integration.tool.unblocked",
          [{ toolName }],
        );
      }
      return c.json(await spaceBlocksRead(orgId, packageId, visibleSpaces));
    },
  );

  /** 404 an agent the caller does not read, as an unknown id, before any read or write. */
  const readableAgent = async (c: Context<AppEnv>) => {
    const agentPackageId = c.req.param("agentPackageId")!;
    const agent = await assertPackageContentRead(c, agentPackageId);
    if (agent.type !== "agent") throw notFound(`Package '${agentPackageId}' not found`);
    return agentPackageId;
  };
  /**
   * The integration as `GET /api/org-packages/…/settings` reads it, from the caller's team spaces
   * only (where an organization pin or default is in force), with the spaces it sees there.
   */
  const configurableIntegration = async (c: Context<AppEnv>) => {
    const teamSpaces = { teamSpacesOnly: true };
    const reach = await assertPackageContentRead(c, packageIdOf(c), teamSpaces);
    const integration = await loadConfigurable(c, reach, teamSpaces);
    if (integration.type !== "integration") {
      throw notFound(`Integration '${integration.id}' not found`);
    }
    return integration;
  };
  type Integration = { id: string; visibleSpaces: VisibleSpace[] };

  /**
   * One organization level (an agent's pin, the default): its read, and its write, delete and
   * reset answering that read and the schedules they disabled. A reset removes each named space's
   * own row as that space's delete door does, decided per space on its `integrations:configure`,
   * and audits it as that door does (`audit.space`); the organization's row has its own name.
   */
  const orgLevel = <T extends { integration: Integration }, S extends AuditPayload, Own>(level: {
    /** The audited name of each row: action `integration.<name>.*`, resource `integration_<name>`. */
    audit: Record<"organization" | "space", string>;
    /** Whether its write can disable a schedule, and so answers `schedules_disabled_count`. */
    writeDisablesSchedules: boolean;
    target: (c: Context<AppEnv>) => Promise<T>;
    resourceId: (c: Context<AppEnv>, target: T) => string;
    read: (orgId: string, target: T) => Promise<object>;
    write: (c: Context<AppEnv>, orgId: string, target: T) => Promise<[S, GovernanceChange<S>]>;
    remove: (c: Context<AppEnv>, orgId: string, target: T) => Promise<GovernanceChange<S>>;
    removeOwn: (
      tx: Tx,
      c: Context<AppEnv>,
      scope: SpaceScope,
      target: T,
    ) => Promise<GovernanceChange<Own>>;
    ownAudit: (previous: Own) => AuditPayload | null;
  }) => {
    const answer = async (
      c: Context<AppEnv>,
      target: T,
      disabled: string[],
      audits: Parameters<typeof recordAuditsFromContext>[1],
      counted = true,
    ) => {
      await removeScheduleJobs(disabled);
      await recordAuditsFromContext(c, audits);
      const view = await level.read(getOrgScope(c).orgId, target);
      return c.json(counted ? { ...view, schedules_disabled_count: disabled.length } : view);
    };
    const audit = (
      c: Context<AppEnv>,
      target: T,
      row: "organization" | "space",
      verb: "upserted" | "deleted",
      before: AuditPayload | null,
      after: AuditPayload,
    ) => ({
      resourceType: `integration_${level.audit[row]}`,
      resourceId: level.resourceId(c, target),
      action: `integration.${level.audit[row]}.${verb}`,
      before,
      after,
    });

    return {
      read: async (c: Context<AppEnv>) =>
        c.json(await level.read(getOrgScope(c).orgId, await level.target(c))),
      write: async (c: Context<AppEnv>) => {
        const target = await level.target(c);
        const [state, written] = await level.write(c, getOrgScope(c).orgId, target);
        const after = { ...state, ...governanceEffectAudit(null, written) };
        return answer(
          c,
          target,
          written.disabledScheduleIds,
          [audit(c, target, "organization", "upserted", written.previous, after)],
          level.writeDisablesSchedules,
        );
      },
      remove: async (c: Context<AppEnv>) => {
        const target = await level.target(c);
        const removed = await level.remove(c, getOrgScope(c).orgId, target);
        const { previous, disabledScheduleIds } = removed;
        const after = governanceEffectAudit(null, removed);
        return answer(c, target, disabledScheduleIds, [
          ...(previous ? [audit(c, target, "organization", "deleted", previous, after)] : []),
        ]);
      },
      reset: async (c: Context<AppEnv>) => {
        const { orgId } = getOrgScope(c);
        const target = await level.target(c);
        const { integration } = target;
        const body = await readJsonBody(c, orgIntegrationResetSchema);
        assertResettable(c, integration.visibleSpaces, body.space_ids, "integrations:configure");
        const written = await resetSpaces(body.space_ids, integration.id, (tx, spaceId) =>
          level.removeOwn(tx, c, { orgId, spaceId }, target),
        );
        return answer(
          c,
          target,
          written.flatMap((space) => space.disabledScheduleIds),
          written.map((space) => ({
            ...audit(
              c,
              target,
              "space",
              "deleted",
              level.ownAudit(space.previous),
              governanceEffectAudit(space.spaceId, space),
            ),
            spaceIdOverride: space.spaceId,
          })),
        );
      },
    };
  };

  const pin = orgLevel({
    audit: { organization: "organization_pin", space: "pin" },
    writeDisablesSchedules: false,
    target: async (c) => {
      const [integration, agentPackageId] = await Promise.all([
        configurableIntegration(c),
        readableAgent(c),
      ]);
      return { integration, agentPackageId };
    },
    resourceId: (c, { agentPackageId }) => pinAuditResourceId(agentPackageId, packageIdOf(c)),
    read: (orgId, { integration, agentPackageId }) =>
      readOrgIntegrationPin(orgId, agentPackageId, integration.id, integration.visibleSpaces),
    write: async (c, orgId, { integration, agentPackageId }) => {
      const body = await readJsonBody(c, setPinSchema);
      const state = {
        connectionIds: body.connection_ids,
        allowAdditionalConnections: body.allow_additional_connections,
      };
      return [
        state,
        await upsertOrgIntegrationPin(agentWriter(c), orgId, agentPackageId, integration.id, state),
      ];
    },
    remove: (c, orgId, { integration, agentPackageId }) =>
      deleteOrgIntegrationPin(agentWriter(c), orgId, agentPackageId, integration.id),
    removeOwn: (tx, c, scope, { integration, agentPackageId }) =>
      removeOwnAdminPin(tx, agentWriter(c), scope, agentPackageId, integration.id),
    ownAudit: (previous) => previous,
  });
  const orgDefault = orgLevel({
    audit: { organization: "organization_default", space: "org_default" },
    writeDisablesSchedules: true,
    target: async (c) => ({ integration: await configurableIntegration(c) }),
    resourceId: (c) => packageIdOf(c),
    read: (orgId, { integration }) =>
      readOrgIntegrationDefault(orgId, integration.id, integration.visibleSpaces),
    write: async (c, orgId, { integration }) => {
      const body = await readJsonBody(c, setIntegrationDefaultSchema);
      const state = { connectionIds: body.connection_ids, enforce: body.enforce };
      return [state, await upsertOrgIntegrationDefault(orgId, integration.id, state)];
    },
    remove: (_c, orgId, { integration }) => deleteOrgIntegrationDefault(orgId, integration.id),
    removeOwn: (tx, _c, scope, { integration }) => removeOwnDefault(tx, scope, integration.id),
    ownAudit: integrationDefaultAudit,
  });
  for (const { levelPath, handlers } of [
    { levelPath: "/:scope{@[^/]+}/:name/pins/:agentPackageId{@[^/]+/[^/]+}", handlers: pin },
    { levelPath: "/:scope{@[^/]+}/:name/default", handlers: orgDefault },
  ]) {
    router.get(levelPath, requireAnyCeiling(["integrations:read"]), handlers.read);
    router.put(levelPath, configure, orgWide, handlers.write);
    router.delete(levelPath, configure, orgWide, handlers.remove);
    router.post(
      `${levelPath}/reset`,
      requireAnyCeiling(["integrations:configure"]),
      handlers.reset,
    );
  }
  return router;
}
