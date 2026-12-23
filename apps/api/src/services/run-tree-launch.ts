// SPDX-License-Identifier: Apache-2.0

/**
 * The launch of a child run by its parent's `start_run` call, through the services of the REST run
 * doors. The tree's own rules: `docs/architecture/RUN_TREES.md`, "Launch".
 */

import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { prefixedId } from "@appstrate/db/ids";
import { fileLinks, files, runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { AGENT_OUTPUT_FILE_PURPOSE } from "@appstrate/core/file-uri";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import { apiAccessValue } from "@appstrate/core/api-access";
import { API_META_KEY, type ConnectionOverrides } from "@appstrate/core/integration";
import type { StartRunRequest } from "@appstrate/core/start-run-client";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { asRecord, isPlainObject } from "@appstrate/core/safe-json";
import {
  ApiError,
  conflict,
  forbidden,
  invalidRequest,
  notFound,
  parseBody,
  type ResolutionFieldError,
} from "../lib/errors.ts";
import { actorFromIds, type Actor } from "../lib/actor.ts";
import { resolveSpaceRole, spacePermissions } from "../lib/space-role.ts";
import { actorRunSpaces, loadSpaceAccess } from "../lib/space-lookup.ts";
import { effectivePermissions, orgPermissions, toScopeCeiling } from "../lib/permissions.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import {
  assertConnectionOverridesAllowed,
  connectionOverridesSchema,
} from "../lib/launch-schemas.ts";
import { findLiveApiKey } from "./api-keys.ts";
import { getPlacedPackage } from "./package-catalog.ts";
import {
  resolveAgentRunVersion,
  VERSION_SELECTOR_DRAFT,
  versionRefOf,
} from "./agent-version-resolver.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import { resolveRunInput, type ParsedInput, type RunInputCaller } from "./input-parser.ts";
import { FILE_CONTENT_GRANT, resolveFilesAcrossSpaces } from "./files.ts";
import { deleteRunWorkspace } from "./run-workspace-storage.ts";
import { filesConsumedEvents } from "./run-input-files.ts";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { prepareAndExecuteRun, resolveRunPreflight } from "./run-pipeline.ts";
import { resolveRunContinuation } from "./run-continuation.ts";
import { runInlinePreflight } from "./inline-run-preflight.ts";
import {
  assertContextFilesFieldAvailable,
  injectContextFiles,
  normalizeContextFileUris,
  triggerInlineRun,
} from "./inline-run.ts";
import { recordAudit } from "./audit.ts";
import { listOrgModels, loadModel } from "./org-models.ts";
import { checkRunTreeRateLimit } from "./org-run-rate-limit.ts";
import { getInlineRunLimits, getPlatformRunLimits } from "./run-limits.ts";
import {
  childDeadline,
  descendantIds,
  hostedRunTreeScope,
  inheritDependencies,
  secondsLeft,
  undeclaredByParent,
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
  /** Absent: `shared`. */
  workspace?: ChildWorkspace;
};

/** One launch under way: who launches, for which call, and the call's signal. */
interface LaunchContext {
  caller: RunTreeCaller;
  parent: Awaited<ReturnType<typeof loadParent>>;
  connectionOverrides: ConnectionOverrides | undefined;
  signal: AbortSignal;
}

/** A child launched, and what its launch warned of, as the run routes answer it. */
interface LaunchedChild {
  runId: string;
  packageId: string;
  warnings: ResolutionFieldError[];
}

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
  return { ...row, actor, hosted };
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

/**
 * The files the parent's actor may give the child: those it reads in the run's space, and, whatever
 * `held` says of files, those the parent run itself received or published and those its descendants
 * published. One it received may live in another space (a chat upload lives in its author's personal
 * one). The container ACL applies to both.
 */
function childInputCaller(
  caller: RunTreeCaller,
  parent: { spaceId: string; actor: Actor },
  held: ReadonlySet<string>,
): RunInputCaller {
  const { orgId } = caller;
  const { spaceId, actor } = parent;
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
          { grants: [{ spaceId, permissions: held }] },
        ),
        resolveFilesAcrossSpaces(orgId, actor, [...ownIds], {
          grants: own.map((file) => ({
            spaceId: file.spaceId,
            permissions: new Set([FILE_CONTENT_GRANT, ...(file.spaceId === spaceId ? held : [])]),
          })),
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
  { caller, parent: { hosted } }: LaunchContext,
  request: ChildRunRequest,
  parentScope: RunTreeScope | null,
): RunTreeLaunch {
  return {
    origin: { runId: caller.runId, toolCallId: caller.toolCallId },
    parentDeadlineAt: hosted.deadlineAt,
    parentScope,
    workspace:
      request.workspace === "separate"
        ? { mode: "separate" }
        : { mode: "shared", sandbox: hosted.sandbox ?? null },
  };
}

/** `launch`, whose input files are already in `runId`'s storage: they go when it fails. */
async function withInputFiles<T>(runId: string, launch: () => Promise<T>): Promise<T> {
  try {
    return await launch();
  } catch (err) {
    await deleteRunWorkspace(runId);
    throw err;
  }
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

async function launchNamedChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "agent" }>,
): Promise<LaunchedChild> {
  const { caller, parent, connectionOverrides, signal } = launch;
  const { orgId } = caller;
  const { spaceId, actor } = parent;
  const held = await runnerPermissions(caller, parent);
  await assertChildModel(request.modelId, orgId, parent.hosted.payerUserId, held);

  const agent = await getPlacedPackage(request.packageId, orgId, spaceId);
  const block = agent ? await agentExecutionBlock({ orgId, spaceId }, agent.id) : "not_placed";
  if (!agent || block === "not_placed") {
    throw new ApiError({
      status: 404,
      code: "agent_not_found",
      title: "Agent Not Found",
      detail: `Agent '${request.packageId}' not found in this run's space`,
    });
  }
  if (block) {
    throw new ApiError({
      status: 404,
      code: "agent_not_active_in_space",
      title: "Agent Not Active",
      detail: `Agent '${agent.id}' is placed in this run's space but not active there.`,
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
  const continuation =
    request.previousResponseId === undefined
      ? undefined
      : await resolveRunContinuation(
          { orgId, spaceId },
          {
            agent: effective,
            overrideVersionLabel,
            previousRunId: request.previousResponseId,
            // Beside what its actor may continue: the runs it launched itself.
            mayContinue: (run) =>
              run.originRunId === caller.runId || continuesRun(held, actor, run),
          },
        );
  const settings = await getPackageSettingsInForce({ orgId, spaceId }, agent.id);
  assertConnectionOverridesAllowed(
    effective.manifest as unknown as Record<string, unknown>,
    connectionOverrides,
  );
  const launchOverrides = toLaunchOverrides(connectionOverrides, "run_override");
  const manifestCache: IntegrationManifestCache = new Map();
  const warnings = await resolveRunPreflight({
    agent: effective,
    versionRef: versionRefOf(overrideVersionLabel),
    spaceId,
    orgId,
    actor,
    launchOverrides,
    manifestCache,
  });

  const runId = prefixedId("run");
  const parsed = await withInputFiles(runId, async () => {
    const inputSchema = effective.manifest.input?.schema;
    const input = await resolveRunInput(
      childInputCaller(caller, parent, held),
      { input: request.input },
      runId,
      inputSchema ? asJSONSchemaObject(inputSchema) : undefined,
      { editorDefaults: settings.values, lockedFields: settings.locked, continuation },
    );
    // The parent stopped meanwhile: it launches no run nobody would wait for.
    signal.throwIfAborted();
    await prepareAndExecuteRun({
      runId,
      agent: effective,
      orgId,
      actor,
      payerUserId: parent.hosted.payerUserId,
      apiKeyId: parent.apiKeyId ?? undefined,
      input: input.input ?? null,
      files: input.uploadedFiles,
      pendingFiles: input.pendingFiles,
      consumedFileIds: input.consumedFiles?.map((file) => file.id),
      givenBackFileIds: input.givenBackFiles?.map((file) => file.id),
      leftOutFiles: input.leftOutFiles,
      modelIds: [...(request.modelId ? [request.modelId] : []), ...settings.modelIds],
      generationConfig: settings.generationConfig,
      generationConfigOverride: request.generation ?? null,
      runSize: settings.runSize,
      overrideVersionLabel,
      spaceId,
      runTree: treeLaunch(launch, request, null),
      continuation,
      launchOverrides,
      manifestCache,
    });
    return input;
  });
  await auditLaunch(caller, parent, runId, parsed, {
    packageId: agent.id,
    versionLabel: overrideVersionLabel ?? null,
  });
  return { runId, packageId: agent.id, warnings };
}

async function launchInlineChild(
  launch: LaunchContext,
  request: Extract<ChildRunRequest, { kind: "inline" }>,
): Promise<LaunchedChild> {
  const { caller, parent, connectionOverrides, signal } = launch;
  const { orgId } = caller;
  const { spaceId, actor } = parent;
  const held = await runnerPermissions(caller, parent);
  await assertChildModel(request.modelId, orgId, parent.hosted.payerUserId, held);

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
    request.manifest,
    {
      ...parentScope,
      configuration: parent.hosted.configuration,
      agentSkills: parent.hosted.agentSkills,
    },
    new Set(drafts.map(([id]) => id)),
  );
  // What the child inherits of its parent's working copies, it runs as its parent does.
  const inherited = (["integrations", "skills"] as const).flatMap((kind) => {
    const named = dependencyIds(request.manifest, kind);
    return dependencyIds(completed, kind).filter((id) => !named.includes(id));
  });
  const dependencyOverrides = Object.fromEntries(drafts.filter(([id]) => inherited.includes(id)));
  const body: InlineRunBody = {
    manifest: {
      // A child that states no `timeout` has all the time its parent has left to give.
      timeout: secondsLeft(
        getPlatformRunLimits().timeout_ceiling_seconds,
        childDeadline(parent.hosted.deadlineAt),
      ),
      ...imposeApiAccess(completed, parentScope),
    },
    prompt: request.prompt,
    ...(request.input ? { input: request.input } : {}),
    connection_overrides: imposedConnections(completed, parentScope, connectionOverrides),
    modelId: request.modelId ?? parent.modelId,
  };
  const preflight = await runInlinePreflight({
    orgId,
    spaceId,
    actor,
    body,
    dependencyOverrides,
    // What the parent holds, the child may depend on: the rest is refused before readiness.
    authorizeDependencies: async (manifest) => {
      const refusal = undeclaredByParent(
        parentScope,
        dependencyIds(manifest, "integrations"),
        dependencyIds(manifest, "skills"),
      );
      if (refusal) throw refusal;
    },
  });

  assertContextFilesFieldAvailable(preflight.manifest, request.input);
  const { manifest, inputPatch } = injectContextFiles(
    preflight.manifest,
    normalizeContextFileUris(request.contextFiles),
  );

  const runId = prefixedId("run");
  const { packageId, parsed } = await withInputFiles(runId, async () => {
    const input = await resolveRunInput(
      childInputCaller(caller, parent, held),
      { input: request.input },
      runId,
      manifest.input?.schema ? asJSONSchemaObject(manifest.input.schema) : undefined,
      { injectedInput: inputPatch },
    );
    signal.throwIfAborted();
    const launched = await triggerInlineRun({
      orgId,
      spaceId,
      actor,
      payerUserId: parent.hosted.payerUserId,
      apiKeyId: parent.apiKeyId ?? undefined,
      generationConfig: parent.generationConfig,
      runSize: parent.runSize,
      runId,
      preflight: { ...preflight, manifest },
      dependencyOverrides,
      parsed: { ...input, generationConfigOverride: request.generation },
      runTree: treeLaunch(launch, request, parentScope),
    });
    return { packageId: launched.packageId, parsed: input };
  });
  await auditLaunch(caller, parent, runId, parsed, { packageId, versionLabel: null });
  return { runId, packageId, warnings: preflight.warnings };
}

/** `run.triggered` and `file.consumed`, as the run routes record them, for the parent's actor. */
async function auditLaunch(
  caller: RunTreeCaller,
  parent: Awaited<ReturnType<typeof loadParent>>,
  runId: string,
  parsed: ParsedInput,
  after: { packageId: string; versionLabel: string | null },
): Promise<void> {
  const by = {
    orgId: caller.orgId,
    spaceId: parent.spaceId,
    actorType: parent.actor.type,
    actorId: parent.actor.id,
  };
  await recordAudit([
    {
      ...by,
      action: "run.triggered",
      resourceType: "run",
      resourceId: runId,
      after: { ...after, origin: "platform", parentRunId: caller.runId },
    },
    ...filesConsumedEvents(runId, parsed).map((event) => ({ ...by, ...event })),
  ]);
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
  const launch: LaunchContext = { caller, parent, connectionOverrides, signal };
  return request.kind === "agent"
    ? launchNamedChild(launch, request)
    : launchInlineChild(launch, request);
}
