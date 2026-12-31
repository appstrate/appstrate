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
import { API_META_KEY, type ConnectionOverrides } from "@appstrate/core/integration";
import { canComposeInline, packagePermission } from "@appstrate/core/permissions";
import type { LaunchMessage } from "@appstrate/core/agent-message";
import type { QuestionReply } from "@appstrate/core/question";
import type { StartRunRequest } from "@appstrate/core/start-run-client";
import { asRecord, isPlainObject } from "@appstrate/core/safe-json";
import {
  ApiError,
  conflict,
  forbidden,
  invalidRequest,
  notFound,
  parseBody,
} from "../lib/errors.ts";
import { actorFromIds } from "../lib/actor.ts";
import { resolveSpaceRole, spacePermissions } from "../lib/space-role.ts";
import { actorRunSpaces, loadSpaceAccess } from "../lib/space-lookup.ts";
import {
  apiKeyCeiling,
  effectivePermissions,
  orgPermissions,
  type SpaceGrant,
} from "../lib/permissions.ts";
import { issuingMessageReader } from "../lib/named-run.ts";
import { ceilingReach } from "../lib/run-bearer.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { continuesRun, type JudgedRun } from "../lib/run-visibility.ts";
import {
  connectionOverridesSchema,
  presentOrUndefined,
  runMessageSchema,
} from "../lib/launch-schemas.ts";
import { findLiveApiKey } from "./api-keys.ts";
import { getPlacedPackage } from "./package-catalog.ts";
import { resolveAgentRunVersion, VERSION_SELECTOR_DRAFT } from "./agent-version-resolver.ts";
import { askedVersion, continuedManifest, optionsInForce, readAskedRun } from "./asked-run.ts";
import type { RunInputCaller } from "./request-files.ts";
import { FILE_CONTENT_GRANT, resolveFilesAcrossSpaces } from "./files.ts";
import { normalizeContextFileUris } from "./inline-run.ts";
import { assertAwaits } from "./run-answer.ts";
import {
  resolveRunContinuation,
  type RunContinuation,
  type SavedAgentLaunch,
} from "./run-continuation.ts";
import {
  inlineDefinition,
  launchRun,
  savedAgentDefinition,
  type LaunchOptions,
  type RunLaunchDoor,
} from "./run-launch.ts";
import { recordAudit } from "./audit.ts";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import { listOrgModels, loadModel } from "./org-models.ts";
import { readPlatformCeiling } from "./platform-ceiling.ts";
import { checkRunTreeRateLimit } from "./org-run-rate-limit.ts";
import type { LoadedPackage } from "../types/index.ts";
import { runAgentIdentity } from "./state/runs.ts";
import { getInlineRunLimits, getPlatformRunLimits } from "./run-limits.ts";
import {
  childDeadline,
  descendantIds,
  hostedRunTreeScope,
  inheritDependencies,
  loopHoldings,
  secondsLeft,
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
  message: LaunchMessage | undefined;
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
    ...(key ? { scopeCeiling: apiKeyCeiling(key.scopes, actor.type) } : {}),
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

/** Who continues a run as a child, and which: beside what its actor may, those its parent launched. */
const childContinuer = ({ caller, parent: { actor }, place: { held } }: LaunchContext) => ({
  mayContinue: (run: JudgedRun & { originRunId: string | null }) =>
    run.originRunId === caller.runId || continuesRun(held, actor, run),
  by: { actor, runId: caller.runId },
});

/** The conversation a child joins, of `saved` or, without it, of an inline run. */
async function childContinuation(
  launch: LaunchContext,
  previousRunId: string | undefined,
  saved?: SavedAgentLaunch,
): Promise<RunContinuation | undefined> {
  if (previousRunId === undefined) return undefined;
  const { caller, place } = launch;
  return resolveRunContinuation(
    { orgId: caller.orgId, spaceId: place.spaceId },
    { saved, previousRunId, ...childContinuer(launch) },
  );
}

async function launchChild(
  launch: LaunchContext,
  runTree: RunTreeLaunch,
  definition: Parameters<typeof launchRun>[1],
  request: Parameters<typeof launchRun>[2],
): Promise<LaunchedChild> {
  const launched = await launchRun(childDoor(launch, runTree), definition, {
    message: launch.message,
    ...request,
  });
  return { ...launched, spaceId: launch.place.spaceId };
}

/** The saved agent a child runs, where it runs. */
async function childAgent(
  { caller: { orgId }, place: { spaceId, reach } }: LaunchContext,
  packageId: string,
): Promise<LoadedPackage> {
  const where = reach ? `space '${spaceId}'` : "this run's space";
  const agent = await getPlacedPackage(packageId, orgId, spaceId);
  const block = agent ? await agentExecutionBlock({ orgId, spaceId }, agent.id) : "not_placed";
  if (!agent || block === "not_placed") {
    throw new ApiError({
      status: 404,
      code: "agent_not_found",
      title: "Agent Not Found",
      detail: `Agent '${packageId}' not found in ${where}`,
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
  return agent;
}

async function launchNamedChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "agent" }>,
): Promise<LaunchedChild> {
  const { caller, parent, place, connectionOverrides } = launch;
  await assertChildModel(request.modelId, caller.orgId, parent.hosted.payerUserId, place.held);
  const agent = await childAgent(launch, request.packageId);
  // A working copy is opted into by a caller who can write the agent; a run proves no such thing.
  if (request.version === VERSION_SELECTOR_DRAFT) {
    throw invalidRequest(
      "A child run launches a published version of an agent, never its working copy: omit `version` or name a published one.",
      "version",
    );
  }
  return launchChildOfAgent(launch, request, agent, {
    version: request.version,
    options: {
      modelIdOverride: request.modelId,
      generationConfigOverride: request.generation,
      connectionOverrides,
    },
    input: request.input,
  });
}

/** Launch `agent` at `version`, under its own settings and `options`. */
async function launchChildOfAgent(
  launch: LaunchContext,
  request: ChildRunRequest,
  agent: LoadedPackage,
  {
    version,
    options,
    ...asked
  }: {
    version: string | undefined;
    options: LaunchOptions;
    input?: Record<string, unknown> | undefined;
    answer?: QuestionReply;
  },
): Promise<LaunchedChild> {
  const { caller, parent, place } = launch;
  const { agent: effective, overrideVersionLabel } = await resolveAgentRunVersion(agent, version);
  const continuation = await childContinuation(launch, request.previousResponseId, {
    agent: effective,
    overrideVersionLabel,
  });
  const definition = await savedAgentDefinition({
    agent: effective,
    overrideVersionLabel,
    options: await optionsInForce(
      caller,
      continuation,
      effective.manifest as unknown as Record<string, unknown>,
      options,
    ),
    orgId: caller.orgId,
    spaceId: place.spaceId,
    actor: parent.actor,
  });
  return launchChild(launch, treeLaunch(launch, request, null), definition, {
    input: undefined,
    ...asked,
    continuation,
  });
}

/** What an inline child of its parent's space holds, judged and imposed from what its parent does. */
function inheritedScope(
  { parent, connectionOverrides }: LaunchContext,
  written: Record<string, unknown>,
  inheritedBefore: Record<string, string>,
) {
  const { hosted: parentScope } = parent;
  const drafts = Object.entries(parent.dependencyOverrides ?? {}).filter(
    ([, version]) => version === VERSION_SELECTOR_DRAFT,
  );
  const completed = inheritDependencies(written, parentScope, new Set(drafts.map(([id]) => id)));
  // What the child inherits of its parent's working copies, it runs as its parent does: its stored
  // manifest names what the run it answers inherited.
  const inherited = (["integrations", "skills"] as const).flatMap((kind) => {
    const named = dependencyIds(written, kind);
    return dependencyIds(completed, kind).filter(
      (id) => !named.includes(id) || inheritedBefore[id] === VERSION_SELECTOR_DRAFT,
    );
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

/**
 * What an inline run launched apart (`ParentScope.apart`) by the loop of `launcherId` holds: the
 * integrations its manifest names, used as its launcher uses them where the manifest says nothing
 * (tools, `api_call` limit, accounts). What it says stays as written, for `childScopeRefusal` to
 * judge; an integration its launcher lacks is refused here.
 */
export function apartScope(
  launcherId: string,
  written: unknown,
  connectionOverrides: ConnectionOverrides | undefined,
) {
  const apart = new Set(listRuntimeBoundSystemIntegrationIds());
  const named = dependencyIds(written, "integrations").filter((id) => !apart.has(id));
  if (named.length === 0 || !isPlainObject(written)) {
    return { parentScope: null, manifest: written, connectionOverrides };
  }
  const { configuration = {}, ...held } = loopHoldings(launcherId);
  const parentScope: ParentScope = { ...held, apart };
  const refusal = undeclaredByParent(parentScope, named, []);
  if (refusal) throw refusal;
  const completed = inheritDependencies(
    written,
    {
      ...parentScope,
      tools: new Map([...held.tools].filter(([id]) => !apart.has(id))),
      configuration,
      agentSkills: new Map(),
    },
    new Set(),
  );
  return {
    parentScope,
    manifest: imposeApiAccess(completed, parentScope),
    connectionOverrides: imposedConnections(completed, parentScope, connectionOverrides),
  };
}

/** What an inline child of another space holds, for an actor who may compose one there. */
function ownScope(
  { caller: { runId, orgId }, place: { spaceId, held }, connectionOverrides }: LaunchContext,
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
  return {
    ...apartScope(runId, written, connectionOverrides),
    dependencyOverrides: undefined,
    authorizeDependencies: async (manifest: unknown) => {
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
    },
  };
}

async function launchInlineChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "inline" }>,
): Promise<LaunchedChild> {
  const { caller, parent, place } = launch;
  await assertChildModel(request.modelId, caller.orgId, parent.hosted.payerUserId, place.held);
  return launchComposedChild(launch, request);
}

/** Launch the inline child of `request`, which may answer a run. */
async function launchComposedChild(
  context: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "inline" }>,
  answer?: QuestionReply,
): Promise<LaunchedChild> {
  const { caller, parent, place } = context;
  const { orgId } = caller;
  const continuation = await childContinuation(context, request.previousResponseId);
  const options = await optionsInForce(caller, continuation, request.manifest, {
    modelIdOverride: request.modelId,
    generationConfigOverride: request.generation,
    connectionOverrides: context.connectionOverrides,
  });
  const launch = { ...context, connectionOverrides: options.connectionOverrides };
  const scope = place.reach
    ? ownScope(launch, request.manifest)
    : inheritedScope(launch, request.manifest, options.dependencyOverrides ?? {});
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
    connection_overrides: scope.connectionOverrides,
  };
  const definition = await inlineDefinition(
    {
      body,
      continuation,
      dependencyOverrides: scope.dependencyOverrides,
      orgId,
      spaceId: place.spaceId,
      actor: parent.actor,
      authorizeDependencies: scope.authorizeDependencies,
    },
    {
      modelIds: [options.modelIdOverride, parent.modelId].filter((id) => id != null),
      generationConfig: parent.generationConfig,
      generationConfigOverride: options.generationConfigOverride,
      runSize: parent.runSize,
    },
  );
  return launchChild(launch, treeLaunch(launch, request, scope.parentScope), definition, {
    input: request.input,
    contextFiles: normalizeContextFileUris(request.contextFiles),
    continuation,
    answer,
  });
}

/** Launch the child that answers one that asked: the saved agent, or the inline run, it was. */
async function launchAnswerChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "answer" }>,
): Promise<LaunchedChild> {
  const { caller, place } = launch;
  const { answer, workspace, previousResponseId } = request;
  const { mayContinue, by } = childContinuer(launch);
  const scope = { orgId: caller.orgId, spaceId: place.spaceId };
  const asked = await readAskedRun(scope, previousResponseId);
  if (!asked || !mayContinue(asked)) throw notFound("Run not found");
  await assertAwaits(db, caller.orgId, asked, by);
  if (!asked.inline) {
    const { connectionOverrides } = launch;
    const agent = await childAgent(launch, runAgentIdentity(asked));
    const version = askedVersion(asked);
    return launchChildOfAgent(launch, request, agent, {
      version,
      answer,
      options: { connectionOverrides },
    });
  }
  // The time the run that asked had left says nothing of what this one has.
  const { timeout: _past, ...manifest } = continuedManifest(asked.manifest);
  return launchComposedChild(
    launch,
    {
      kind: "inline",
      manifest,
      prompt: asked.prompt,
      previousResponseId,
      ...(workspace ? { workspace } : {}),
    },
    answer,
  );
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
  const { message, connection_overrides: connectionOverrides } = parseBody(
    z.object({
      message: runMessageSchema.optional(),
      connection_overrides: connectionOverridesSchema.optional(),
    }),
    { message: request.message, connection_overrides: request.connectionOverrides },
  );
  const { spaceId } = parent;
  const place =
    request.spaceId === undefined || request.spaceId === spaceId
      ? { spaceId, held: await runnerPermissions(caller, parent) }
      : await otherSpace(caller, parent, request.spaceId);
  const launch: LaunchContext = { caller, parent, place, message, connectionOverrides, signal };
  switch (request.kind) {
    case "agent":
      return launchNamedChild(launch, request);
    case "inline":
      return launchInlineChild(launch, request);
    case "answer":
      return launchAnswerChild(launch, request);
  }
}
