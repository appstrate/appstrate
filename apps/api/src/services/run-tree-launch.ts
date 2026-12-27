// SPDX-License-Identifier: Apache-2.0

/**
 * The launch of a child run by its parent's `start_run` call, through the services of the REST run
 * doors. The tree's own rules: `docs/architecture/RUN_TREES.md`, "Launch".
 */

import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import { fileLinks, files, runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { AGENT_OUTPUT_FILE_PURPOSE } from "@appstrate/core/file-uri";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import { apiAccessValue } from "@appstrate/core/api-access";
import {
  API_META_KEY,
  type ConnectionOverrides,
  type ResolvedConnectionMap,
} from "@appstrate/core/integration";
import { canComposeInline, packagePermission } from "@appstrate/core/permissions";
import type { StartRunRequest } from "@appstrate/core/start-run-client";
import { asRecord, isPlainObject } from "@appstrate/core/safe-json";
import { getEnv } from "@appstrate/env";
import {
  ApiError,
  conflict,
  forbidden,
  invalidRequest,
  notFound,
  parseBody,
} from "../lib/errors.ts";
import { actorFromIds, type Actor } from "../lib/actor.ts";
import { resolveSpaceRole, spacePermissions } from "../lib/space-role.ts";
import { actorRunSpaces, loadSpaceAccess } from "../lib/space-lookup.ts";
import {
  effectivePermissions,
  orgPermissions,
  toScopeCeiling,
  type SpaceGrant,
} from "../lib/permissions.ts";
import { issuingMessageReader } from "../lib/named-run.ts";
import { ceilingReach } from "../lib/run-bearer.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import { connectionOverridesSchema } from "../lib/launch-schemas.ts";
import { findLiveApiKey } from "./api-keys.ts";
import { getPlacedPackage } from "./package-catalog.ts";
import { resolveAgentRunVersion, VERSION_SELECTOR_DRAFT } from "./agent-version-resolver.ts";
import type { RunInputCaller } from "./input-parser.ts";
import { FILE_CONTENT_GRANT, resolveFilesAcrossSpaces } from "./files.ts";
import {
  resolveRunContinuation,
  type RunContinuation,
  type SavedAgentLaunch,
} from "./run-continuation.ts";
import {
  inlineDefinition,
  launchRun,
  presentOrUndefined,
  savedAgentDefinition,
  type RunLaunchDoor,
} from "./run-launch.ts";
import { recordAudit } from "./audit.ts";
import type { InlineRunPreflightResult } from "./inline-run-preflight.ts";
import { resolveRunConnectionsOrError } from "./integration-connection-resolver.ts";
import { listReachableConnections } from "./integration-connections.ts";
import type { ResolvedIntegrationVersionMap } from "./integration-service.ts";
import { resolveIntegrationSpawns } from "./integration-spawn-resolver.ts";
import { freezeRunSpawnDependencies } from "./run-integration-versions.ts";
import { listSpaceDefaultsForResolver } from "./space-integration-defaults-service.ts";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import type { AgentManifest } from "../types/index.ts";
import { listOrgModels, loadModel } from "./org-models.ts";
import { readPlatformCeiling } from "./platform-ceiling.ts";
import { checkRunTreeRateLimit } from "./org-run-rate-limit.ts";
import { getInlineRunLimits, getPlatformRunLimits } from "./run-limits.ts";
import {
  childDeadline,
  childScopeRefusal,
  descendantIds,
  hostedRunTreeScope,
  inheritDependencies,
  loopHoldings,
  secondsLeft,
  specApiAccess,
  specTools,
  undeclaredByParent,
  type ParentScope,
  type RunTreeLaunch,
  type RunTreeScope,
} from "./run-tree.ts";

/** The run calling `start_run`, and the call. */
export interface RunTreeCaller {
  runId: string;
  orgId: string;
  toolCallId: string;
}

/** Where a child runs its local integrations: in its parent's sandbox, or in one of its own. */
export type ChildWorkspace = "shared" | "separate";

/** A child run to launch, as `shapeStartRun` checked it. */
export type ChildRunRequest = StartRunRequest & {
  /** Absent: `shared`, or `separate` in another space. */
  workspace?: ChildWorkspace;
  /** Another space than its parent's to run in, which only a run holding Appstrate's tools names. */
  spaceId?: string;
};

/** One launch under way: who launches, for which call, and the call's signal. */
interface LaunchContext {
  caller: RunTreeCaller;
  parent: Awaited<ReturnType<typeof loadParent>>;
  place: ChildPlace;
  connectionOverrides: ConnectionOverrides | undefined;
  signal: AbortSignal;
}

/** Where a child runs, and what its parent's actor holds there now, `agents:run` included. */
interface ChildPlace {
  spaceId: string;
  held: ReadonlySet<string>;
  /**
   * Set in another space than its parent's, to what the actor holds in each space it reaches. A
   * saved agent is then one the actor could launch there itself; an inline child has the actor's
   * rights there, and no integration its parent lacks ({@link apartScope}).
   */
  reach?: readonly SpaceGrant[];
}

/** A child launched, where, and what its launch warned of, as the run routes answer it. */
type LaunchedChild = Awaited<ReturnType<typeof launchRun>> & { spaceId: string };

/** The parent of a launch: its row as the child needs it, and the scope its loop holds. */
async function loadParent(caller: RunTreeCaller) {
  const [row] = await db
    .select({
      spaceId: runs.spaceId,
      status: runs.status,
      userId: runs.userId,
      endUserId: runs.endUserId,
      apiKeyId: runs.apiKeyId,
      rootRunId: runs.rootRunId,
      modelId: runs.modelId,
      generationConfig: runs.generationConfig,
      runSize: runs.runSize,
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
      dependencyOverrides: runs.dependencyOverrides,
      platformCeiling: runs.platformCeiling,
    })
    .from(runs)
    .where(and(eq(runs.id, caller.runId), eq(runs.orgId, caller.orgId)))
    .limit(1);
  if (!row || !ACTIVE_RUN_STATUSES.has(row.status)) {
    throw conflict("run_tree_parent_ended", `Run '${caller.runId}' has ended: it launches no run`);
  }
  const hosted = hostedRunTreeScope(caller.runId);
  const actor = actorFromIds(row.userId, row.endUserId);
  if (!actor) {
    throw new ApiError({
      status: 403,
      code: "run_tree_actor_missing",
      title: "Forbidden",
      detail: "This run acts for nobody, so it has nobody to launch a child run for.",
    });
  }
  return { ...row, platformCeiling: readPlatformCeiling(row.platformCeiling), actor, hosted };
}

type ParentActor = Pick<Awaited<ReturnType<typeof loadParent>>, "spaceId" | "actor" | "apiKeyId">;

/**
 * What a request of the actor would hold in the space now, made with the API key the parent was
 * launched with, if any: nothing once the actor lost the space, or the key is no longer in force.
 */
async function actorPermissions(
  { actor, spaceId, apiKeyId }: ParentActor,
  orgId: string,
): Promise<ReadonlySet<string>> {
  const none: ReadonlySet<string> = new Set();
  const key = apiKeyId === null ? null : await findLiveApiKey({ orgId, spaceId }, apiKeyId);
  if (apiKeyId !== null && !key) return none;
  if (actor.type === "end_user") {
    const member = await actorRunSpaces(actor, orgId, [spaceId]);
    if (!member.has(spaceId)) return none;
    // An end-user runs agents of a space it belongs to (as a schedule it created does) and reads
    // its own runs and files there. One a key names holds what the key holds.
    if (!key) return new Set(["agents:run", "runs:read", FILE_CONTENT_GRANT]);
  }
  const userId = key?.userId ?? actor.id;
  const snapshot = await loadSpaceAccess(spaceId, orgId, userId);
  if (snapshot?.orgRole == null) return none;
  const role = resolveSpaceRole(
    snapshot.orgRole,
    snapshot.space,
    snapshot.member,
    // A key carries its creator's authority, never their personal space.
    key ? null : userId,
    snapshot.personalDefault,
  );
  return effectivePermissions({
    orgPermissions: orgPermissions(snapshot.orgRole),
    spacePermissions: spacePermissions(role),
    ...(key ? { scopeCeiling: toScopeCeiling(key.scopes) } : {}),
  });
}

/** What the parent's actor holds in its space, `agents:run` included. */
async function runnerPermissions(
  caller: RunTreeCaller,
  parent: ParentActor,
): Promise<ReadonlySet<string>> {
  const held = await actorPermissions(parent, caller.orgId);
  if (held.has("agents:run")) return held;
  throw forbidden(
    "The actor of this run, or the API key it was launched with, does not hold 'agents:run' in " +
      "its space: it cannot launch a child run.",
  );
}

/** The place of a child in `spaceId`, another space than its parent's, under the parent's ceiling. */
async function otherSpace(
  { orgId }: RunTreeCaller,
  { actor, platformCeiling: ceiling }: Awaited<ReturnType<typeof loadParent>>,
  spaceId: string,
): Promise<ChildPlace> {
  const reach = ceiling ? await ceilingReach(orgId, actor.id, ceiling) : [];
  const held = reach.find((grant) => grant.spaceId === spaceId)?.permissions;
  if (!ceiling || !held?.has("agents:run")) {
    throw forbidden(`The person of this run may not launch a run in space '${spaceId}' from it.`);
  }
  // Before anything runs there: the conversation is then shown only to who still reaches that space.
  if (ceiling.chatSessionId) {
    await touchLaunchingSessionSpaces(orgId, ceiling.chatSessionId, [spaceId]);
  }
  return { spaceId, held, reach };
}

/**
 * The files the parent's actor may give the child: those it reads in the child's space, or in any it
 * reaches for a child of another space than its parent's; and, whatever that says of files, those the
 * parent run itself received or published and those its descendants published. One it received may
 * live in another space (a chat upload lives in its author's personal one). The container ACL
 * applies to all.
 */
function childInputCaller(
  caller: RunTreeCaller,
  { actor, platformCeiling: ceiling }: Awaited<ReturnType<typeof loadParent>>,
  { spaceId, held, reach = [{ spaceId, permissions: held }] }: ChildPlace,
): RunInputCaller {
  const { orgId } = caller;
  const messageReader = ceiling
    ? () => issuingMessageReader(orgId, actor.id, { id: caller.runId, ceiling })
    : undefined;
  return {
    orgId,
    spaceId,
    actor,
    resolveFiles: async (ids) => {
      const own = await db
        .select({ id: files.id, spaceId: files.spaceId })
        .from(files)
        .leftJoin(
          fileLinks,
          and(eq(fileLinks.fileId, files.id), eq(fileLinks.consumerRunId, caller.runId)),
        )
        .where(
          and(
            eq(files.orgId, orgId),
            inArray(files.id, [...ids]),
            // An upload is contained in the run that received it; any other file is linked to it.
            or(
              eq(files.runId, caller.runId),
              isNotNull(fileLinks.fileId),
              and(
                eq(files.purpose, AGENT_OUTPUT_FILE_PURPOSE),
                inArray(files.runId, descendantIds(orgId, caller.runId)),
              ),
            ),
          ),
        );
      const ownIds = new Set(own.map((file) => file.id));
      const [inSpace, ofParent] = await Promise.all([
        resolveFilesAcrossSpaces(
          orgId,
          actor,
          ids.filter((id) => !ownIds.has(id)),
          { grants: reach, ...(messageReader ? { messageReader } : {}) },
        ),
        resolveFilesAcrossSpaces(orgId, actor, [...ownIds], {
          grants: own.map((file) => ({
            spaceId: file.spaceId,
            permissions: new Set([
              FILE_CONTENT_GRANT,
              ...(reach.find((grant) => grant.spaceId === file.spaceId)?.permissions ?? []),
            ]),
          })),
          ...(messageReader ? { messageReader } : {}),
        }),
      ]);
      return [...inSpace, ...ofParent];
    },
  };
}

/**
 * Refuse a model the organization does not have. A run holds no tool that lists models, so the
 * refusal names those it may launch a child on, to an actor who may read them.
 */
async function assertChildModel(
  modelId: string | undefined,
  orgId: string,
  payerUserId: string | null,
  held: ReadonlySet<string>,
): Promise<void> {
  if (!modelId || (await loadModel(orgId, modelId, null))) return;
  const usable = held.has("models:read")
    ? (await listOrgModels(orgId, payerUserId)).filter((m) => m.enabled && !m.needs_reconnection)
    : [];
  throw notFound(
    `Model '${modelId}' not found. ` +
      (usable.length > 0
        ? `\`modelId\` takes one of: ${usable.map((m) => `${m.id} (${m.label})`).join(", ")}.`
        : "Omit `modelId`."),
  );
}

/** What the pipeline judges the child on. */
function treeLaunch(
  { caller, parent: { hosted }, place }: LaunchContext,
  request: ChildRunRequest,
  parentScope: ParentScope | null,
): RunTreeLaunch {
  if (place.reach && request.workspace === "shared") {
    throw invalidRequest(
      "A child run in another space has a workspace of its own: omit `workspace`.",
      "workspace",
    );
  }
  return {
    origin: { runId: caller.runId, toolCallId: caller.toolCallId },
    parentDeadlineAt: hosted.deadlineAt,
    parentScope,
    workspace:
      place.reach || request.workspace === "separate"
        ? { mode: "separate" }
        : { mode: "shared", sandbox: hosted.sandbox ?? null },
  };
}

/** A child launches as its parent's actor, on its parent's payer and key. */
function childDoor(
  { caller, parent, place, signal }: LaunchContext,
  runTree: RunTreeLaunch,
): RunLaunchDoor {
  const by = {
    orgId: caller.orgId,
    spaceId: place.spaceId,
    actorType: parent.actor.type,
    actorId: parent.actor.id,
  };
  return {
    caller: childInputCaller(caller, parent, place),
    payerUserId: parent.hosted.payerUserId,
    apiKeyId: parent.apiKeyId ?? undefined,
    runTree,
    launchedFrom: { byLoop: true, ceiling: parent.platformCeiling },
    audit: (events) => recordAudit(events.map((event) => ({ ...by, ...event }))),
    signal,
  };
}

/** The ids a manifest's `dependencies.<kind>` table names. */
function dependencyIds(manifest: unknown, kind: "integrations" | "skills"): string[] {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.dependencies)) return [];
  const table = manifest.dependencies[kind];
  return isPlainObject(table) ? Object.keys(table) : [];
}

/**
 * The connection picks an inline child launches with: the caller's own, and for every other
 * integration it declares, the connections its parent is bound to.
 */
function imposedConnections(
  manifest: unknown,
  parent: RunTreeScope,
  requested: ConnectionOverrides | undefined,
): ConnectionOverrides {
  const imposed: Record<string, string[]> = {};
  for (const id of dependencyIds(manifest, "integrations")) {
    const bound = parent.connections?.[id];
    if (bound) imposed[id] = bound.map((c) => c.connectionId);
  }
  return { ...imposed, ...requested };
}

/**
 * An inline child's manifest under its parent's `api_call` limits: each of `methods` and `uris` it
 * leaves open takes its parent's. One it sets stays as written, for `childScopeRefusal` to judge.
 */
function imposeApiAccess(
  manifest: Record<string, unknown>,
  { apiAccess }: RunTreeScope,
): Record<string, unknown> {
  const own = manifest.integrations_configuration ?? {};
  if (!isPlainObject(own)) return manifest;
  const declared = dependencyIds(manifest, "integrations");
  const configuration = { ...own };
  for (const [id, held] of apiAccess) {
    const config = own[id] ?? {};
    const set = apiAccessValue(config) ?? {};
    // No manifest can state a limit that cannot be read: the child is refused on its scope.
    const unreadable = held.methods?.length === 0;
    if (unreadable || !declared.includes(id) || !isPlainObject(config) || !isPlainObject(set)) {
      continue;
    }
    const limit = { ...held, ...set };
    if (Object.keys(limit).length === 0) continue;
    configuration[id] = { ...config, _meta: { ...asRecord(config._meta), [API_META_KEY]: limit } };
  }
  return { ...manifest, integrations_configuration: configuration };
}

/** The conversation a child joins, of `saved` or, without it, of an inline run. */
async function childContinuation(
  { caller, parent, place: { spaceId, held } }: LaunchContext,
  { previousResponseId }: ChildRunRequest,
  saved?: SavedAgentLaunch,
): Promise<RunContinuation | undefined> {
  if (previousResponseId === undefined) return undefined;
  return resolveRunContinuation(
    { orgId: caller.orgId, spaceId },
    {
      saved,
      previousRunId: previousResponseId,
      // Beside what its actor may continue: the runs its parent launched itself.
      mayContinue: (run) =>
        run.originRunId === caller.runId || continuesRun(held, parent.actor, run),
    },
  );
}

async function launchChild(
  launch: LaunchContext,
  runTree: RunTreeLaunch,
  definition: Parameters<typeof launchRun>[1],
  request: Parameters<typeof launchRun>[2],
): Promise<LaunchedChild> {
  const launched = await launchRun(childDoor(launch, runTree), definition, request);
  return { ...launched, spaceId: launch.place.spaceId };
}

async function launchNamedChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "agent" }>,
): Promise<LaunchedChild> {
  const { caller, parent, place, connectionOverrides } = launch;
  const { orgId } = caller;
  const { actor } = parent;
  const { spaceId } = place;
  const where = place.reach ? `space '${spaceId}'` : "this run's space";
  await assertChildModel(request.modelId, orgId, parent.hosted.payerUserId, place.held);

  const agent = await getPlacedPackage(request.packageId, orgId, spaceId);
  const block = agent ? await agentExecutionBlock({ orgId, spaceId }, agent.id) : "not_placed";
  if (!agent || block === "not_placed") {
    throw new ApiError({
      status: 404,
      code: "agent_not_found",
      title: "Agent Not Found",
      detail: `Agent '${request.packageId}' not found in ${where}`,
    });
  }
  if (block) {
    throw new ApiError({
      status: 404,
      code: "agent_not_active_in_space",
      title: "Agent Not Active",
      detail: `Agent '${agent.id}' is placed in ${where} but not active there.`,
    });
  }
  // A working copy is opted into by a caller who can write the agent; a run proves no such thing.
  if (request.version === VERSION_SELECTOR_DRAFT) {
    throw invalidRequest(
      "A child run launches a published version of an agent, never its working copy: omit `version` or name a published one.",
      "version",
    );
  }
  const { agent: effective, overrideVersionLabel } = await resolveAgentRunVersion(
    agent,
    request.version,
  );
  const continuation = await childContinuation(launch, request, {
    agent: effective,
    overrideVersionLabel,
  });
  const definition = await savedAgentDefinition({
    agent: effective,
    overrideVersionLabel,
    options: {
      modelIdOverride: request.modelId,
      generationConfigOverride: request.generation,
      connectionOverrides,
    },
    orgId,
    spaceId,
    actor,
  });
  return launchChild(launch, treeLaunch(launch, request, null), definition, {
    input: request.input,
    continuation,
  });
}

/** What an inline child of its parent's space holds, judged and imposed from what its parent does. */
function inheritedScope(
  { parent, connectionOverrides }: LaunchContext,
  written: Record<string, unknown>,
) {
  const parentScope: RunTreeScope = {
    integrationVersions: parent.resolvedIntegrationVersions ?? {},
    tools: parent.hosted.tools,
    apiAccess: parent.hosted.apiAccess,
    skills: parent.hosted.skills,
    connections: parent.resolvedConnections,
  };
  const drafts = Object.entries(parent.dependencyOverrides ?? {}).filter(
    ([, version]) => version === VERSION_SELECTOR_DRAFT,
  );
  const completed = inheritDependencies(
    written,
    {
      ...parentScope,
      configuration: parent.hosted.configuration,
      agentSkills: parent.hosted.agentSkills,
    },
    new Set(drafts.map(([id]) => id)),
  );
  // What the child inherits of its parent's working copies, it runs as its parent does.
  const inherited = (["integrations", "skills"] as const).flatMap((kind) => {
    const named = dependencyIds(written, kind);
    return dependencyIds(completed, kind).filter((id) => !named.includes(id));
  });
  return {
    parentScope,
    manifest: imposeApiAccess(completed, parentScope),
    connectionOverrides: imposedConnections(completed, parentScope, connectionOverrides),
    dependencyOverrides: presentOrUndefined(
      Object.fromEntries(drafts.filter(([id]) => inherited.includes(id))),
    ),
    // What the parent holds, the child may depend on: the rest is refused before readiness.
    authorizeDependencies: async (manifest: unknown) => {
      const refusal = undeclaredByParent(
        parentScope,
        dependencyIds(manifest, "integrations"),
        dependencyIds(manifest, "skills"),
      );
      if (refusal) throw refusal;
    },
  };
}

/** What the row of an inline run's launcher records of its integrations. */
interface RecordedLauncher {
  runId: string;
  resolvedConnections: ResolvedConnectionMap | null;
  resolvedIntegrationVersions: ResolvedIntegrationVersionMap | null;
}

/** Where an inline run is launched apart from its launcher (`ParentScope.apart`), and as whom. */
interface ApartLaunch {
  spaceId: string;
  actor: Actor;
  connectionOverrides: ConnectionOverrides | undefined;
  /** Whether the actor may depend on the packages the manifest names there. */
  authorizePackages: (manifest: AgentManifest) => Promise<void>;
}

/**
 * What an inline run launched apart holds: the integrations its manifest names, used as its launcher
 * uses them where the manifest says nothing (tools, `api_call` limit, accounts). What it says stays
 * as written, for `childScopeRefusal` to judge.
 */
async function apartScope(
  launcher: RecordedLauncher,
  { spaceId, actor, connectionOverrides, authorizePackages }: ApartLaunch,
  written: unknown,
) {
  const apart = new Set(listRuntimeBoundSystemIntegrationIds());
  const named = judgedIntegrations(written);
  const {
    tools,
    apiAccess,
    configuration = {},
  } = named.length > 0
    ? loopHoldings(launcher.runId)
    : { tools: new Map() as ParentScope["tools"], apiAccess: new Map() };
  const parentScope: ParentScope = {
    integrationVersions: launcher.resolvedIntegrationVersions ?? {},
    tools,
    apiAccess,
    skills: new Set(),
    connections: launcher.resolvedConnections,
    apart,
  };
  if (named.length === 0 || !isPlainObject(written)) {
    return {
      parentScope,
      manifest: written,
      connectionOverrides,
      authorizeDependencies: authorizePackages,
    };
  }
  const completed = inheritDependencies(
    written,
    {
      ...parentScope,
      tools: new Map([...tools].filter(([id]) => !apart.has(id))),
      configuration,
      agentSkills: new Map(),
    },
    new Set(),
  );
  // Accounts a space enforces are bound whatever a launch names: they are judged as bound.
  const enforced = await listSpaceDefaultsForResolver(spaceId);
  const imposed = Object.fromEntries(
    Object.entries(imposedConnections(completed, parentScope, undefined)).filter(
      ([id]) => !apart.has(id) && !connectionOverrides?.[id] && !enforced[id]?.enforce,
    ),
  );
  return {
    parentScope,
    manifest: imposeApiAccess(completed, parentScope),
    connectionOverrides: presentOrUndefined({ ...imposed, ...connectionOverrides }),
    authorizeDependencies: async (manifest: AgentManifest) => {
      const refusal = undeclaredByParent(parentScope, named, []);
      if (refusal) throw refusal;
      await authorizePackages(manifest);
      const reached = await listReachableConnections(
        { spaceId, actor },
        "usable",
        Object.keys(imposed),
      );
      const reachable = new Set(reached.map(({ id }) => id));
      for (const [id, bound] of Object.entries(imposed)) {
        if (bound.every((connectionId) => reachable.has(connectionId))) continue;
        throw new ApiError({
          status: 403,
          code: "run_tree_connection_not_held",
          title: "Forbidden",
          detail:
            `The connection this run uses for '${id}' cannot be used in space '${spaceId}', and a ` +
            "child run uses its parent's connections. Launch it in a space where that connection " +
            "can be used.",
        });
      }
    },
  };
}

/** The integrations `manifest` names that a launcher must hold: all but those part of every run. */
function judgedIntegrations(manifest: unknown): string[] {
  const apart = listRuntimeBoundSystemIntegrationIds();
  return dependencyIds(manifest, "integrations").filter((id) => !apart.includes(id));
}

/** What an inline run launched by a request of `launcherId`, a run or a chat message, holds. */
export async function requestedInlineScope(
  { launcherId, orgId, ...launch }: ApartLaunch & { launcherId: string; orgId: string },
  written: unknown,
) {
  const [row] = await db
    .select({
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
    })
    .from(runs)
    .where(and(eq(runs.id, launcherId), eq(runs.orgId, orgId)))
    .limit(1);
  const recorded = row ?? { resolvedConnections: null, resolvedIntegrationVersions: null };
  return apartScope({ ...recorded, runId: launcherId }, launch, written);
}

/**
 * Refuses an inline run holding what its launcher does not, from what its launch would resolve: the
 * refusal of the pipeline (`prepareAndExecuteRun`), for a run nobody launches.
 */
export async function assertHeldByLauncher(
  parentScope: ParentScope,
  {
    orgId,
    spaceId,
    actor,
    agent,
    launchOverrides,
    manifestCache,
  }: { orgId: string; spaceId: string; actor: Actor } & Pick<
    InlineRunPreflightResult,
    "agent" | "launchOverrides" | "manifestCache"
  >,
): Promise<void> {
  const agentManifest = agent.manifest as Record<string, unknown>;
  const integrationVersions = await freezeRunSpawnDependencies({ agent, orgId, manifestCache });
  const bound = await resolveRunConnectionsOrError(
    {
      agentManifest,
      packageId: agent.id,
      actor,
      scope: { orgId, spaceId },
      launchOverrides,
      manifestCache,
    },
    VERSION_SELECTOR_DRAFT,
  );
  if (!bound.ok) throw bound.error;
  const { specs } = await resolveIntegrationSpawns({
    orgId,
    spaceId,
    actor,
    agentManifest,
    resolvedConnections: bound.resolved,
    servedWithoutConnection: bound.servedWithoutConnection.map((served) => served.integrationId),
    integrationVersions,
    sandboxEgress: getEnv().SANDBOX_EGRESS,
    manifestCache,
  });
  const refusal = childScopeRefusal(parentScope, {
    integrationVersions,
    tools: specTools(specs),
    apiAccess: specApiAccess(specs),
    // A run launched by a request is not judged on its skills (`ParentScope.apart`).
    skills: new Set(),
    connections: bound.resolved,
  });
  if (refusal) throw refusal;
}

/**
 * Refuses the integrations of an inline run a loop asks to execute outside the platform, where
 * nothing holds it to its launcher's tools.
 */
export function assertRemoteInlineHoldsNoIntegration(manifest: unknown): void {
  const [id] = judgedIntegrations(manifest);
  if (id === undefined) return;
  throw new ApiError({
    status: 403,
    code: "run_tree_integration_not_held",
    title: "Forbidden",
    detail:
      `A run launches no inline run that uses an integration ('${id}') and executes outside the ` +
      "platform. Remove it from `manifest.dependencies.integrations`, or launch the run on the platform.",
  });
}

/** What an inline child of another space holds, for an actor who may compose one there. */
async function ownScope(
  {
    caller: { runId, orgId },
    parent,
    place: { spaceId, held },
    connectionOverrides,
  }: LaunchContext,
  written: Record<string, unknown>,
) {
  if (!canComposeInline((permission) => held.has(permission))) {
    throw new ApiError({
      status: 403,
      code: "inline_run_not_allowed_in_space",
      title: "Inline Run Not Allowed",
      detail: `The role of this run's person in space '${spaceId}' does not allow composing an inline run.`,
    });
  }
  const authorizePackages = async (manifest: unknown) => {
    for (const [kind, type] of [
      ["integrations", "integration"],
      ["skills", "skill"],
    ] as const) {
      for (const id of dependencyIds(manifest, kind)) {
        const readable = held.has(packagePermission(type, "read"));
        if (readable && (await getPlacedPackage(id, orgId, spaceId))) continue;
        throw notFound(`The ${type} '${id}' is not in space '${spaceId}'.`);
      }
    }
  };
  const scope = await apartScope(
    { ...parent, runId },
    { spaceId, actor: parent.actor, connectionOverrides, authorizePackages },
    written,
  );
  return { ...scope, dependencyOverrides: undefined };
}

async function launchInlineChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "inline" }>,
): Promise<LaunchedChild> {
  const { caller, parent, place } = launch;
  const { orgId } = caller;
  await assertChildModel(request.modelId, orgId, parent.hosted.payerUserId, place.held);
  const continuation = await childContinuation(launch, request);
  const scope = await (place.reach ? ownScope : inheritedScope)(launch, request.manifest);
  const body: InlineRunBody = {
    manifest: {
      // A child that states no `timeout` has all the time its parent has left to give.
      timeout: secondsLeft(
        getPlatformRunLimits().timeout_ceiling_seconds,
        childDeadline(parent.hosted.deadlineAt),
      ),
      ...asRecord(scope.manifest),
    },
    prompt: request.prompt,
    ...(request.input ? { input: request.input } : {}),
    context_files: request.contextFiles,
    connection_overrides: scope.connectionOverrides,
    modelId: request.modelId ?? parent.modelId,
  };
  const definition = await inlineDefinition(
    {
      body,
      dependencyOverrides: scope.dependencyOverrides,
      orgId,
      spaceId: place.spaceId,
      actor: parent.actor,
      authorizeDependencies: scope.authorizeDependencies,
    },
    {
      modelIds: [body.modelId].filter((id) => id != null),
      generationConfig: parent.generationConfig,
      generationConfigOverride: request.generation,
      runSize: parent.runSize,
    },
  );
  return launchChild(launch, treeLaunch(launch, request, scope.parentScope), definition, {
    input: request.input,
    continuation,
  });
}

/**
 * Launch a child of the calling run; resolves once its row exists and its loop is dispatched.
 * `signal` is the tool call's: once it aborts, no run is created.
 */
export async function launchChildRun(
  caller: RunTreeCaller,
  request: ChildRunRequest,
  signal: AbortSignal,
): Promise<LaunchedChild> {
  const parent = await loadParent(caller);
  const cap = getInlineRunLimits().rate_per_min;
  const rate = await checkRunTreeRateLimit(parent.rootRunId ?? caller.runId, cap);
  if (!rate.ok) {
    throw new ApiError({
      status: 429,
      code: "run_tree_rate_limited",
      title: "Too Many Requests",
      detail: `The runs of this run's tree launch at most ${cap} child runs per minute. Retry in ${rate.retryAfterSeconds}s.`,
      retryAfter: rate.retryAfterSeconds,
    });
  }
  const { connection_overrides: connectionOverrides } = parseBody(
    z.object({ connection_overrides: connectionOverridesSchema.optional() }),
    { connection_overrides: request.connectionOverrides },
  );
  const { spaceId } = parent;
  const place =
    request.spaceId === undefined || request.spaceId === spaceId
      ? { spaceId, held: await runnerPermissions(caller, parent) }
      : await otherSpace(caller, parent, request.spaceId);
  const launch: LaunchContext = { caller, parent, place, connectionOverrides, signal };
  return request.kind === "agent"
    ? launchNamedChild(launch, request)
    : launchInlineChild(launch, request);
}
