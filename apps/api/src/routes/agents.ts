// SPDX-License-Identifier: Apache-2.0

import { spaceListCaller } from "./integrations.ts";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, LoadedPackage } from "../types/index.ts";
import { listResponse } from "@appstrate/core/list-query";
import { closedSet, parseStrictQuery } from "../lib/list-query.ts";
import { listAgentIndex } from "../services/package-index.ts";
import {
  listPinnedSlots,
  listMemories,
  deleteMemory,
  deleteAllMemories,
  deleteCheckpoint,
  deletePinnedSlotById,
  scopeFromActor,
  type PersistenceScope,
} from "../services/state/package-persistence.ts";
import { assertLockedFieldsSatisfiable, storedInputValues } from "../services/input-resolution.ts";
import { dropLockedFieldsFromSchedules } from "../services/scheduler.ts";
import { db } from "@appstrate/db/client";
import { updateSpacePackage } from "../services/space-packages.ts";
import {
  readSettingLevels,
  scalarsInForce,
  type OrgPackageSettings,
  type SpacePackageSettings,
} from "../services/package-settings.ts";
import { changedInputFields, recordSettingsChanges } from "../services/package-settings-audit.ts";
import { assertProxyChoiceExists } from "../services/org-proxies.ts";
import {
  resolveAgentRunVersion,
  selectorlessAgentManifest,
} from "../services/agent-version-resolver.ts";
import { readPublishedIntegrationManifests } from "../services/integration-service.ts";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { getIntegrationSourceKind } from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { launchSpacesLookup } from "../lib/launch-spaces.ts";
import { requireActiveAgent, requireAgent, requireAgentOrInlineRun } from "../middleware/guards.ts";
import { assertPermission, requirePermission } from "../middleware/require-permission.ts";
import { getActor } from "../lib/actor.ts";
import { parseScopedName } from "@appstrate/core/naming";
import { computeIntegrity } from "@appstrate/core/integrity";
import { z } from "zod";
import { ApiError, forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { asJSONSchemaObject, type JSONSchemaObject } from "@appstrate/core/form";
import { getSpaceScope } from "../lib/scope.ts";
import { serializeStringListOfLists } from "@appstrate/core/structured-fields";
import { selectedApprovedTools } from "../services/integration-tool-policy.ts";
import { callerSpaceGrant, type SpaceGrant } from "../lib/permissions.ts";
import { loadSchedule } from "../services/scheduler.ts";
import { resolveAgentConnectionReadiness } from "../services/integration-pins-service.ts";
import { spaceGenerationForModelPatch } from "../services/org-models.ts";
import {
  buildBundleForAgentExport,
  buildBundleFromAgentDraft,
  resolveExportVersion,
} from "../services/bundle-assembly.ts";
import {
  assertCatalogPackageAccess,
  assertDraftSelectorAllowed,
  assertPackageCopyAllowed,
  defaultDefinitionSelector,
  packageAccessSpaces,
  requireAgentRead,
} from "../lib/package-access.ts";
import {
  writeBundleToBuffer,
  parsePackageIdentity,
  type Bundle,
} from "@appstrate/afps-runtime/bundle";
import { toBundleApiError } from "../services/run-launcher/bundle-error-mapping.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import {
  describeRunSizes,
  getPlatformRunLimits,
  runIsSized,
  runSizeSchema,
} from "../services/run-limits.ts";
import { getExecutionMode } from "../infra/mode.ts";
import { orchestratorAgentResources } from "../services/orchestrator/registry.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
export const proxyIdSchema = z.object({ proxyId: z.string().nullable() }).strict();
export const agentRunSizeSchema = z.object({ run_size: runSizeSchema.nullable() }).strict();
export const modelIdSchema = z
  .object({
    modelId: z.string().nullable(),
    generation: modelGenerationSettingsSchema.nullable().optional(),
  })
  .strict();

/**
 * Body of `PUT /api/agents/{scope}/{name}/input-settings` — the agent's stored
 * input settings for this space.
 *
 * `values` are layer 2 of the input resolution (editor defaults, partial by
 * design); `locked_fields` names the input fields no caller may set at
 * launch. Both are full replacements, not patches: the editor form owns the
 * whole document, so an omitted key means "cleared", never "unchanged".
 *
 * Both members are therefore MANDATORY and the object is `.strict()`: a body
 * that omits one, or that carries an unknown key, is a 400 rather than a
 * silent erasure of the stored values and locks.
 */
export const agentInputSettingsSchema = z
  .object({
    values: z.record(z.string(), z.unknown()),
    locked_fields: z.array(z.string().min(1)),
  })
  .strict();

/**
 * Parse the `actor_type` / `actor_id` query-param pair shared by the
 * persistence GET / DELETE routes into a {@link PersistenceScope}.
 * Omitting both fields leaves the actor scope unrestricted for authorized callers.
 */
function scopeFromQueryParams(
  actorTypeParam: string | undefined,
  actorIdParam: string | undefined,
): PersistenceScope | undefined {
  if (actorTypeParam === undefined && actorIdParam === undefined) return undefined;
  if (actorTypeParam === "shared" && actorIdParam === undefined) return { type: "shared" };
  if ((actorTypeParam === "user" || actorTypeParam === "end_user") && actorIdParam) {
    return { type: actorTypeParam, id: actorIdParam };
  }
  throw invalidRequest("Invalid actor_type / actor_id combination", "actor_id");
}

/**
 * Read guards for the package types a bundle can carry BEYOND its root.
 *
 * Both export paths walk `depTypes: ["skills", "integrations"]`, so a skill or
 * an integration is what can appear. Anything else fails CLOSED — an archive
 * must never ship bytes whose read scope this route does not name.
 */
const BUNDLE_DEPENDENCY_READ_GUARDS = new Map<string, ReturnType<typeof requirePermission>>([
  ["skill", requirePermission("skills", "read")],
  ["integration", requirePermission("integrations", "read")],
]);

/**
 * Authorize the DEPENDENCY bytes an export is about to hand out.
 *
 * `agents:read` covers the root agent, whose files the export narrows to
 * `manifest.json` + `prompt.md`. Dependencies are a different surface: the
 * catalog puts a dependency's ENTIRE stored file map into the archive
 * (`DbPackageCatalog.fetch` extracts the whole published artifact — the same
 * catalog for a `?source=draft` export as for a published one, since only the
 * ROOT of a draft export is a working copy). A bundle carrying a skill or an
 * integration therefore hands out exactly the bytes
 * `GET /api/packages/{scope}/{name}/files[/content]` serves — and
 * those need `skills:read` / `integrations:read`, resolved per package TYPE
 * rather than one blanket scope. Without this guard the export is a looser door to the same
 * bytes: an `agents:read`-only credential is 403'd on the file explorer and
 * served the identical content here.
 *
 * Checked against the ASSEMBLED bundle, not the root manifest, so transitive
 * deps and any future widening of `depTypes` are covered by construction.
 *
 * Every dependency also needs live catalog reachability. This allows a readable
 * source in another accessible space while hiding packages confined to private
 * spaces. And each one is a COPY leaving the platform, so it answers the org's
 * copy restriction the way its own `download` would: an integration archive
 * that route refuses must not leave inside a bundle (skills and system
 * packages stay exempt inside the helper).
 */
async function requireBundleDependencyReadPermissions(
  c: Context<AppEnv>,
  bundle: Bundle,
  copySource: Parameters<typeof assertPackageCopyAllowed>[2],
): Promise<void> {
  const checked = new Set<string>();
  for (const [identity, pkg] of bundle.packages) {
    if (identity === bundle.root) continue;
    const rawType = asRecord(pkg.manifest).type;
    const type = typeof rawType === "string" ? rawType : "";
    const parsed = parsePackageIdentity(identity);
    if (!parsed) throw invalidRequest(`Invalid package identity: ${identity}`);
    // The read scope is per TYPE, so it is proven once; reachability is per
    // PACKAGE and runs for every dependency. The scope comes first so a caller
    // holding none of it is told which permission it lacks rather than which
    // packages exist.
    if (!checked.has(type)) {
      checked.add(type);
      const guard = BUNDLE_DEPENDENCY_READ_GUARDS.get(type);
      if (!guard) {
        throw forbidden(
          `Insufficient permissions: the bundle carries a '${type || "unknown"}' dependency and no read scope is defined for that type`,
        );
      }
      // `requirePermission` is middleware; invoking it with a no-op `next`
      // reuses the same 403 shape, denial audit hook, and fail-closed semantics
      // as every route-level RBAC call site.
      await guard(c, async () => {});
    }
    const dependency = await assertCatalogPackageAccess(c, parsed.packageId);
    await assertPackageCopyAllowed(c, dependency, copySource);
  }
}

/**
 * The query of both persistence reads. `actor_type` / `actor_id` are honoured
 * only in a space whose grant holds `persistence:delete`.
 */
const persistenceQuerySchema = z
  .object({
    kind: closedSet(["pinned", "memory"]),
    actor_type: closedSet(["user", "end_user", "shared"]),
    actor_id: z.string().optional(),
    runId: z.string().optional(),
  })
  .strict();

/**
 * The persistence snapshot of `packageId` over `grants`, each row naming its `spaceId`:
 * `GET /api/agents/{scope}/{name}/persistence` (one grant) and
 * `GET /api/orgs/{orgId}/agents/{scope}/{name}/persistence` (one grant per space). The actor
 * partition is judged per space: a grant holding `persistence:delete` sees every actor's rows
 * there (or the `actor_type` it names); any other sees its own actor scope plus the shared rows.
 */
export async function respondAgentPersistence(
  c: Context<AppEnv>,
  packageId: string,
  grants: readonly SpaceGrant[],
) {
  const query = parseStrictQuery(c, persistenceQuerySchema);
  const wantsPinned = query.kind !== "memory";
  const wantsMemory = query.kind !== "pinned";
  const runIdParam = query.runId;

  const overrideScope = scopeFromQueryParams(query.actor_type, query.actor_id);
  const callerScope = scopeFromActor(getActor(c));

  const perSpace = await Promise.all(
    grants.map(async ({ spaceId, permissions }) => {
      // `persistence:read` gates the route and every role holds it, so the
      // cross-actor view is gated on `persistence:delete`, the admin-grade
      // action of this family. A reader naming no actor then sees every
      // actor's rows; `runId` only filters rows, never changes whose.
      const readsEveryActor = permissions.has("persistence:delete");
      const visibleScope = readsEveryActor ? overrideScope : callerScope;
      const [pinned, memories] = await Promise.all([
        wantsPinned ? listPinnedSlots(packageId, spaceId, visibleScope, runIdParam) : [],
        wantsMemory ? listMemories(packageId, spaceId, visibleScope, runIdParam) : [],
      ]);
      return {
        pinned: pinned.map((slot) => ({
          id: slot.id,
          key: slot.key,
          content: slot.content,
          runId: slot.runId,
          actor_type: slot.actorType,
          actor_id: slot.actorId,
          createdAt: slot.createdAt?.toISOString() ?? null,
          updatedAt: slot.updatedAt?.toISOString() ?? null,
          spaceId,
        })),
        memories: memories.map((m) => ({
          id: m.id,
          content: m.content,
          runId: m.runId,
          actor_type: m.actorType,
          actor_id: m.actorId,
          pinned: m.pinned,
          createdAt: m.createdAt?.toISOString() ?? null,
          spaceId,
        })),
      };
    }),
  );

  // Each space's order holds across spaces: pinned slots newest update first, memories oldest first.
  const time = (value: string | null) => (value ? Date.parse(value) : 0);
  const pinned = perSpace
    .flatMap((space) => space.pinned)
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
  const memories = perSpace
    .flatMap((space) => space.memories)
    .sort((a, b) => time(a.createdAt) - time(b.createdAt));

  // One resource, not a list: a snapshot of both halves under the SAME
  // actor-scope resolution, never paginated; `kind` narrows it.
  return c.json({
    object: "agent_persistence",
    pinned: wantsPinned ? pinned : undefined,
    memories: wantsMemory ? memories : undefined,
  });
}

/**
 * The agent index over `grants`: `GET /api/agents` (`singleSpaceId`: its space) and
 * `GET /api/orgs/{orgId}/agents`.
 */
export async function respondAgentIndex(
  c: Context<AppEnv>,
  orgId: string,
  grants: SpaceGrant[],
  singleSpaceId?: string,
) {
  return c.json(
    listResponse(
      await listAgentIndex(orgId, grants, getActor(c), packageAccessSpaces(c), singleSpaceId),
    ),
  );
}

/**
 * The input schema an agent's stored values are held to: the DRAFT's for an author who can write
 * the agent — they are editing it — else the latest published version's. The selector the detail
 * page rendered and the readiness badge judged (`defaultDefinitionSelector`), so the editor never
 * validates against a definition the form did not show.
 */
export async function agentInputSchema(
  c: Context<AppEnv>,
  loaded: LoadedPackage,
): Promise<JSONSchemaObject> {
  const { selector } = await defaultDefinitionSelector(c, loaded);
  const { agent } = await resolveAgentRunVersion(loaded, selector);
  return asJSONSchemaObject(agent.manifest.input?.schema ?? { type: "object", properties: {} });
}

type SettingLevels = { space: SpacePackageSettings; organization: OrgPackageSettings };

/** The proxy resource: the space's own choice (`null` inherits) beside its organization's, and the one in force. */
function proxySetting({ space, organization }: SettingLevels) {
  return {
    proxyId: space.proxyId,
    organization: { proxyId: organization.proxyId },
    in_force: scalarsInForce(space, organization).proxy,
  };
}

/** The model resource: the space's own choice (`null` inherits) beside its organization's, and the one in force. */
function modelSetting({ space, organization }: SettingLevels) {
  return {
    modelId: space.modelId,
    generation: space.generationConfig,
    organization: { modelId: organization.modelId, generation: organization.generationConfig },
    in_force: scalarsInForce(space, organization).model,
  };
}

/**
 * The run-size resource of the agent in the space; `in_force` is the size a run gets, held under the
 * operator ceiling, and `applied` whether a run of the manifest a launch without a version runs is
 * sized at all.
 */
async function runSizeSetting(
  agentId: string,
  orgId: string,
  { space, organization }: SettingLevels,
) {
  const manifest = await selectorlessAgentManifest(agentId);
  const declared = manifest ? parseManifestIntegrations(manifest).map((entry) => entry.id) : [];
  const { manifests } = await readPublishedIntegrationManifests(declared, orgId);
  return {
    run_size: space.runSize,
    organization: { run_size: organization.runSize },
    in_force: scalarsInForce(space, organization).run_size,
    ...describeRunSizes(
      orchestratorAgentResources(getExecutionMode()),
      getPlatformRunLimits(),
      runIsSized([...manifests.values()].map(getIntegrationSourceKind)),
    ),
  };
}

export function createAgentsRouter() {
  const router = new Hono<AppEnv>();

  // GET /api/agents — the agents index of the current space (`listAgentIndex`)
  router.get("/", requireAgentRead, (c) => {
    const scope = getSpaceScope(c);
    return respondAgentIndex(c, scope.orgId, [callerSpaceGrant(c)], scope.spaceId);
  });

  // PUT /api/agents/:scope/:name/input-settings — save the agent's stored
  // input defaults + field locks (admin-only).
  router.put(
    `/${SCOPED_PACKAGE_ROUTE}/input-settings`,
    requirePermission("agents", "configure"),
    requireAgent(),
    async (c) => {
      const scope = getSpaceScope(c);
      const agent = c.get("package");
      const schema = await agentInputSchema(c, agent);
      const body = await readJsonBody(c, agentInputSettingsSchema);

      const values = storedInputValues(schema, body.values);
      const { space: before } = await readSettingLevels(scope, agent.id);

      // A required field locked with no value behind it is invisible at launch
      // AND unsatisfiable — every run would fail and nobody could see why.
      assertLockedFieldsSatisfiable(schema, body.locked_fields, values);

      // Reconcile the schedules the new lock set just invalidated, in the same
      // transaction: a schedule that froze a now-locked field would otherwise
      // fail `locked_input_field` on every tick forever — the schedule is not
      // disabled by a failed fire. Its frozen value is dropped so the field
      // re-resolves from the editor value, which is what a fresh launch does.
      await db.transaction(async (tx) => {
        await updateSpacePackage(
          scope,
          agent.id,
          { inputSettings: { values, locked: body.locked_fields } },
          { tx },
        );
        await dropLockedFieldsFromSchedules(tx, scope, agent.id, body.locked_fields);
      });

      await recordSettingsChanges(c, [
        {
          packageId: agent.id,
          level: "space",
          spaceId: scope.spaceId,
          changes: { locked: [before.locked, body.locked_fields] },
          fields: changedInputFields(before.values, values),
        },
      ]);

      // 200 + the bare persisted resource: validation failures are
      // 400s, so a 200 needs no valid:true scrap.
      return c.json({ values, locked_fields: body.locked_fields });
    },
  );

  // GET /api/agents/:scope/:name/proxy — get agent proxy configuration.
  // Permission BEFORE `requireAgent()`, as on every agent route: that
  // middleware 404s on an unknown agent, so the reverse order answers "does
  // this agent exist?" to a caller that is not allowed to read agents at all —
  // 403-vs-404 enumerates the space's private catalog. The order is
  // enforced by `test/integration/middleware/agent-lookup-permission-order.test.ts`.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/proxy`,
    requirePermission("agents", "read"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      return c.json(proxySetting(await readSettingLevels(getSpaceScope(c), agent.id)));
    },
  );

  // GET /api/agents/:scope/:name/connection-readiness — bulk integration
  // connection readiness for the agent: run-blocking verdict (activation and
  // connections, the resolver the run-kickoff 409 uses, on the same pinned
  // manifests) + the per-integration management DTO.
  // Reporting on `?version=draft` is the author's view, gated in the handler by
  // the package's home space (`assertDraftSelectorAllowed`).
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/connection-readiness`,
    requirePermission("integrations", "read"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);
      const scheduleId = c.req.query("scheduleId");
      let dependencyOverrides: Record<string, string> | null = null;
      if (scheduleId !== undefined) {
        assertPermission(c, "schedules", "read");
        const schedule = await loadSchedule(scheduleId, scope);
        if (!schedule || schedule.packageId !== agent.id) throw notFound("Schedule not found");
        // The schedule write authorized these stored pins. This read may reuse them but
        // cannot select a new dependency draft or resolve connections as the schedule's actor.
        dependencyOverrides = schedule.dependency_overrides;
      }
      // Resolved ONCE and handed to both: the gate and the default selector ask
      // the same question of the same package, and each one resolving the
      // caller's spaces for itself is two full space walks per badge.
      await assertDraftSelectorAllowed(c, agent.id, c.req.query("version"));
      // The connection lists' own caller, so the picker cannot promise what they refuse.
      const [caller, orgRole] = spaceListCaller(c);
      return c.json(
        await resolveAgentConnectionReadiness({
          scope,
          dependencyOverrides,
          agentPackageId: agent.id,
          caller,
          orgRole,
          // The ROUTER decides which definition readiness judges, and it is
          // EXACTLY the one the detail page rendered: an explicit selector (a
          // `draft` one only for a caller who may write the agent), else
          // `defaultDefinitionSelector`. Deriving it a second way is how the
          // badge came to 404 a page that had just rendered. The service takes
          // the answer and never re-derives it.
          version: c.req.query("version") || (await defaultDefinitionSelector(c, agent)).selector,
        }),
      );
    },
  );

  // PUT /api/agents/:scope/:name/proxy — set agent proxy override (admin-only)
  router.put(
    `/${SCOPED_PACKAGE_ROUTE}/proxy`,
    requirePermission("agents", "configure"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);
      const data = await readJsonBody(c, proxyIdSchema);
      await assertProxyChoiceExists(scope.orgId, data.proxyId);

      const { space: before } = await readSettingLevels(scope, agent.id);
      await updateSpacePackage(scope, agent.id, { proxyId: data.proxyId });
      const levels = await readSettingLevels(scope, agent.id);

      await recordSettingsChanges(c, [
        {
          packageId: agent.id,
          level: "space",
          spaceId: scope.spaceId,
          changes: { proxyId: [before.proxyId, levels.space.proxyId] },
        },
      ]);

      // The bare proxy-setting resource, as GET /agents/:scope/:name/proxy answers it.
      return c.json(proxySetting(levels));
    },
  );

  // GET /api/agents/:scope/:name/run-size — the agent's run size in this space
  // and the sizes this instance offers.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/run-size`,
    requirePermission("agents", "read"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);
      return c.json(
        await runSizeSetting(agent.id, scope.orgId, await readSettingLevels(scope, agent.id)),
      );
    },
  );

  // PUT /api/agents/:scope/:name/run-size — set the agent's run size in this space.
  router.put(
    `/${SCOPED_PACKAGE_ROUTE}/run-size`,
    requirePermission("agents", "configure"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);
      const data = await readJsonBody(c, agentRunSizeSchema);

      const { space: before } = await readSettingLevels(scope, agent.id);
      await updateSpacePackage(scope, agent.id, { runSize: data.run_size });
      const levels = await readSettingLevels(scope, agent.id);

      await recordSettingsChanges(c, [
        {
          packageId: agent.id,
          level: "space",
          spaceId: scope.spaceId,
          changes: { runSize: [before.runSize, levels.space.runSize] },
        },
      ]);

      return c.json(await runSizeSetting(agent.id, scope.orgId, levels));
    },
  );

  // GET /api/agents/:scope/:name/model — get agent model configuration.
  // `agents:run` opens it too: this is where the launch form reads the model a
  // run will resolve to, and the body carries no manifest and no prompt.
  router.get(`/${SCOPED_PACKAGE_ROUTE}/model`, requireAgentRead, requireAgent(), async (c) => {
    const agent = c.get("package");
    return c.json(modelSetting(await readSettingLevels(getSpaceScope(c), agent.id)));
  });

  // PATCH /api/agents/:scope/:name/model — merge-update the agent model override (admin-only)
  router.patch(
    `/${SCOPED_PACKAGE_ROUTE}/model`,
    requirePermission("agents", "configure"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const scope = getSpaceScope(c);
      const data = await readJsonBody(c, modelIdSchema);

      const { space: before, generation } = await spaceGenerationForModelPatch(
        scope,
        agent.id,
        { modelId: data.modelId, generation: data.generation },
        "generation",
      );

      await updateSpacePackage(scope, agent.id, {
        modelId: data.modelId,
        ...(generation !== undefined ? { generationConfig: generation } : {}),
      });

      const levels = await readSettingLevels(scope, agent.id);
      await recordSettingsChanges(c, [
        {
          packageId: agent.id,
          level: "space",
          spaceId: scope.spaceId,
          changes: {
            modelId: [before.modelId, levels.space.modelId],
            generation: [before.generationConfig, levels.space.generationConfig],
          },
        },
      ]);

      // The bare model-setting resource, as GET /agents/:scope/:name/model answers it.
      return c.json(modelSetting(levels));
    },
  );

  // ─────────────────────────────────────────────────────────────────
  // Unified persistence (checkpoints + memories)
  // ─────────────────────────────────────────────────────────────────

  // GET /api/agents/:scope/:name/persistence?kind=&actor_type=&actor_id=
  // Read the unified persistence rows visible to the caller.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/persistence`,
    requirePermission("persistence", "read"),
    requireAgentOrInlineRun(),
    (c) => respondAgentPersistence(c, c.get("package").id, [callerSpaceGrant(c)]),
  );

  // DELETE /api/agents/:scope/:name/persistence/memories/:id
  router.delete(
    `/${SCOPED_PACKAGE_ROUTE}/persistence/memories/:id`,
    requirePermission("persistence", "delete"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const spaceId = c.get("spaceId");
      const result = z.coerce.number().int().min(1).safeParse(c.req.param("id"));
      if (!result.success) {
        throw invalidRequest("Invalid memory id", "id");
      }
      const deleted = await deleteMemory(result.data, agent.id, spaceId);
      if (!deleted) {
        throw notFound("Memory not found");
      }
      await recordAuditFromContext(c, {
        action: "agent.memory_deleted",
        resourceType: "agent",
        resourceId: agent.id,
        after: { memoryId: result.data },
      });
      return c.body(null, 204);
    },
  );

  // DELETE /api/agents/:scope/:name/persistence/pinned/:id
  router.delete(
    `/${SCOPED_PACKAGE_ROUTE}/persistence/pinned/:id`,
    requirePermission("persistence", "delete"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const spaceId = c.get("spaceId");
      const result = z.coerce.number().int().min(1).safeParse(c.req.param("id"));
      if (!result.success) {
        throw invalidRequest("Invalid pinned slot id", "id");
      }
      const deleted = await deletePinnedSlotById(result.data, agent.id, spaceId);
      if (!deleted) {
        throw notFound("Pinned slot not found");
      }
      await recordAuditFromContext(c, {
        action: "agent.pinned_slot_deleted",
        resourceType: "agent",
        resourceId: agent.id,
        after: { pinnedSlotId: result.data },
      });
      return c.body(null, 204);
    },
  );

  // DELETE /api/agents/:scope/:name/persistence?kind=&actor_type=&actor_id=
  // Bulk delete: by default wipes every memory + checkpoint for the agent
  // in this space. Narrow with query params.
  router.delete(
    `/${SCOPED_PACKAGE_ROUTE}/persistence`,
    requirePermission("persistence", "delete"),
    requireAgent(),
    async (c) => {
      const agent = c.get("package");
      const spaceId = c.get("spaceId");
      const {
        kind: kindParam,
        actor_type: actorTypeParam,
        actor_id: actorIdParam,
      } = parseStrictQuery(c, persistenceQuerySchema.omit({ runId: true }));

      const scope = scopeFromQueryParams(actorTypeParam, actorIdParam);

      let memoriesDeleted = 0;
      let checkpointDeleted = false;

      if (!kindParam || kindParam === "memory") {
        memoriesDeleted = await deleteAllMemories(agent.id, spaceId, scope);
      }
      if ((!kindParam || kindParam === "pinned") && scope) {
        // Checkpoint slot is upserted per-scope; require an explicit scope here.
        // (Bulk-delete of every pinned slot key is intentionally not exposed —
        // each named slot must be deleted individually via DELETE /pinned/:id.)
        checkpointDeleted = await deleteCheckpoint(agent.id, spaceId, scope);
      }

      await recordAuditFromContext(c, {
        action: "agent.persistence_bulk_deleted",
        resourceType: "agent",
        resourceId: agent.id,
        after: {
          kind: kindParam ?? "all",
          actorType: actorTypeParam ?? null,
          actorId: actorIdParam ?? null,
          memoriesDeleted,
          checkpointDeleted,
        },
      });

      return c.json({
        memory_count: memoriesDeleted,
        checkpoint_count: checkpointDeleted ? 1 : 0,
      });
    },
  );

  // GET /api/agents/:scope/:name/bundle — export the agent as an .afps-bundle
  // (multi-package archive with pinned versions of every transitive dep).
  //
  // An EXECUTION door despite the verb: the bundle is what the CLI runs, so it
  // mounts `requireActiveAgent()` like the other two. That middleware is what
  // tells "not placed here" from "placed but switched off", which is the
  // distinction the CLI's run-by-id flow needs to prompt for an activation
  // rather than suggest a typo — and it lives there, once, so the three doors
  // answer this agent the same way.
  // Past `agents:read` the handler refuses on the package
  // itself — the org's copy restriction (`assertPackageCopyAllowed`), draft
  // ownership (`assertDraftSelectorAllowed`), and a per-type read scope plus
  // the same copy restriction for every dependency the assembled bundle carries.
  router.get(
    `/${SCOPED_PACKAGE_ROUTE}/bundle`,
    rateLimit(30),
    requirePermission("agents", "read"),
    requireAgent(),
    // An export checks no integration activation, so neither does `active_in_spaces`.
    requireActiveAgent(async (c) => {
      const agent = c.get("package");
      const source = c.req.query("source");
      await assertDraftSelectorAllowed(c, agent.id, source);
      return launchSpacesLookup(c, ["agents:read"], { integrations: false, version: source })({
        packageId: agent.id,
        manifest: agent.manifest,
      });
    }),
    async (c) => {
      const scopeParam = c.req.param("scope")!;
      const nameParam = c.req.param("name")!;
      const packageId = `${scopeParam}/${nameParam}`;
      const orgId = c.get("orgId");
      const versionSpec = c.req.query("version") ?? null;
      const sourceQuery = c.req.query("source");
      // `source=draft` exports the agent's current draft state instead of a
      // published version, for the authors who own that working copy: the CLI
      // asks for it on an explicit `@draft` spec so a never-published agent can
      // still be run locally. Default stays `published`, which is what every
      // other caller — and every omitted selector — resolves to.
      // `version=…` is mutually exclusive with `source=draft`.
      if (sourceQuery && sourceQuery !== "draft" && sourceQuery !== "published") {
        throw new ApiError({
          status: 400,
          code: "invalid_source",
          title: "Invalid Source",
          detail: `?source must be 'draft' or 'published' (got '${sourceQuery}')`,
        });
      }
      const useDraft = sourceQuery === "draft";
      if (useDraft && versionSpec) {
        throw new ApiError({
          status: 400,
          code: "draft_with_version",
          title: "Conflicting Query",
          detail: "?source=draft cannot be combined with ?version — drafts have no published id",
        });
      }

      const agent = c.get("package");
      // A bundle is the agent AND every transitive dependency's stored files in
      // one archive the caller walks away with — a COPY leaving the platform,
      // which is what `org_settings.restrict_package_copy` governs (RBAC spec
      // §6.10). Read + active is not enough: without this gate a restricted
      // organization's `download` refusal is one `--local` run away from being
      // pointless. Gated here on the ROOT agent and, once the bundle is
      // assembled, on every dependency it carries (skills and system packages
      // exempt inside the helper). The consequence is deliberate: `appstrate
      // run @scope/agent --local` answers 403 `package_copy_restricted` there.
      // A SERVER-side run is unaffected; it assembles the same bundle without
      // handing it over.
      const accessible = await packageAccessSpaces(c);
      const root = await assertCatalogPackageAccess(c, packageId);
      await assertPackageCopyAllowed(c, root, { orgId, accessible });
      // An EXPORTED draft is a draft run with the bytes handed over as well:
      // the archive carries the unpublished manifest and prompt, and `--local`
      // executes them on the caller's machine. Refusing `?version=draft` on the
      // run route while serving the same definition here would make that 403 a
      // formality, so the one predicate that says who owns a working copy
      // decides both (403 `draft_not_writable`). It gates the ROOT, which is
      // the only draft the archive carries: the closure resolves against
      // published versions (`buildBundleFromAgentDraft`), so no dependency's
      // working copy leaves by this door without its own `dependency_overrides`
      // gate.
      await assertDraftSelectorAllowed(c, packageId, useDraft ? "draft" : undefined);
      const scope = getSpaceScope(c);

      // Omit time-varying metadata (createdAt) so two exports of the same
      // (package, version) produce byte-identical archives — this makes
      // the export cache-friendly and the determinism contract explicit.
      // The resolved version is surfaced in `X-Bundle-Version` so the CLI
      // can attribute the run to a concrete version label without parsing
      // the manifest itself (and without trusting a tag that may have moved
      // between bundle download and run creation).
      let versionLabel: string;
      let bytes: Uint8Array;
      let approvedTools: [integrationId: string, tool: string][];
      try {
        let bundle;
        if (useDraft) {
          bundle = await buildBundleFromAgentDraft(agent, scope, { builder: "appstrate-platform" });
          versionLabel = "draft";
        } else {
          // With no `?version`, `resolveExportVersion` falls back to the
          // `latest` dist-tag and raises the GENERIC `not_found` when nothing
          // is published — on the wire indistinguishable from "no such agent",
          // so the CLI tells the user to check their spelling for an agent that
          // exists and has merely never been released. Re-raise it as the code
          // the other execution doors already publish for exactly this
          // condition (`services/agent-version-resolver.ts`). An EXPLICIT
          // `?version` keeps its own 404: there the spec really does name a
          // version that does not resolve.
          try {
            versionLabel = (await resolveExportVersion(agent.id, versionSpec)).version;
          } catch (err) {
            if (!versionSpec && err instanceof ApiError && err.status === 404) {
              throw new ApiError({
                status: 404,
                code: "no_published_version",
                title: "No Published Version",
                detail: `Agent '${agent.id}' has no published version — publish one, or export the working copy with ?source=draft`,
              });
            }
            throw err;
          }
          bundle = await buildBundleForAgentExport(agent.id, scope, {
            versionSpec: versionLabel,
            metadata: { builder: "appstrate-platform" },
          });
        }
        // The archive carries every dependency's full stored file map, which
        // `agents:read` does not authorize. Gate on the read scope of each
        // dependency TYPE and on its copy restriction before any bytes are
        // serialised, so this route is not a looser door to the same content
        // the package file explorer and `download` guard.
        await requireBundleDependencyReadPermissions(c, bundle, { orgId, accessible });
        approvedTools = await selectedApprovedTools(
          scope,
          bundle.packages.get(bundle.root)!.manifest,
        );
        // Serialization stays inside the try: `writeBundleToBuffer` re-validates
        // the assembled map and raises the same `BundleError` family, so leaving
        // it outside would keep that throw on the untyped path.
        bytes = writeBundleToBuffer(bundle);
      } catch (err) {
        // Export reads the same stored artifacts a run does and reaches
        // dependencies through the same catalog, so it raises the same
        // bundle-layer errors. Map them onto the RFC 9457 contract the run path
        // already uses; without this they reach the global handler as an opaque
        // `500 internal_error`.
        //
        // Anything the mapper does not own returns null and rethrows untouched,
        // keeping its own status — the 404s from `resolveExportVersion`, the 400
        // from an invalid draft manifest, the 403 from the dependency read-scope
        // guard above.
        const mapped = toBundleApiError(err);
        if (mapped) throw mapped;
        throw err;
      }
      const parsed = parseScopedName(agent.id);
      const safeName = parsed ? `${parsed.scope}-${parsed.name}` : "bundle";

      // X-Bundle-Integrity is the SHA256 of the wire bytes — the CLI
      // recomputes the same digest on the downloaded archive to detect
      // transport-level corruption (proxies, CDN, partial reads). The
      // in-archive `bundle.integrity` field is a different, AFPS-spec
      // contract (canonical packages-map JSON SRI) and intentionally
      // does not equal the zip-bytes SHA — sending it as the header
      // would always trip `integrity_mismatch` on a clean download.
      const wireIntegrity = computeIntegrity(new Uint8Array(bytes));

      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          // Standard `application/zip` so generic ZIP tooling, browser
          // download flows, and proxy/CDN content sniffing all work without
          // special-casing. The vendor type added no compatibility benefit
          // and broke streaming clients that match on MIME.
          "Content-Type": "application/zip",
          "Content-Length": String(bytes.byteLength),
          // Filename uses `.zip` so OS file managers (which dispatch by
          // extension, not MIME) hand the file off to the system archive
          // tool. The double extension `.afps-bundle.zip` keeps the AFPS
          // bundle marker in the filename for users who care, while
          // staying portable. RFC 6266 escaping: `safeName` is built
          // from the scoped agent id which is `[a-z0-9-/_]` only, so
          // no quoting hazard here.
          "Content-Disposition": `attachment; filename="${safeName}.afps-bundle.zip"`,
          "X-Bundle-Integrity": wireIntegrity,
          "X-Bundle-Version": versionLabel,
          // Tools that run here only because this space approved them: the archive does not carry
          // that approval, so the importer is told which ones to review. A header, not archive
          // metadata: it depends on this space, and the archive stays byte-identical per version.
          // An RFC 9651 List of Inner Lists `("@scope/name" "tool")`.
          ...(approvedTools.length > 0
            ? { "Appstrate-Space-Approved-Tools": serializeStringListOfLists(approvedTools) }
            : {}),
        },
      });
    },
  );

  return router;
}
