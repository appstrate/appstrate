// SPDX-License-Identifier: Apache-2.0

/**
 * The launch of a child run by its parent's `start_run` call (`run-tools-mcp.ts`), through the
 * same services as `POST /api/agents/{scope}/{name}/run` and `POST /api/runs/inline`: the agent's
 * placement and activation, version resolution, input resolution, readiness, preflight gates,
 * quotas and the run's audit are theirs. What is the tree's own:
 *
 *   - the child acts for the parent's actor, in the parent's space, on the parent's payer;
 *   - the actor must hold `agents:run` there (`agents:write` too to compose an inline child);
 *   - an inline child holds only what its parent holds (`childScopeRefusal`), and is bound to its
 *     parent's connections;
 *   - its input files are read as the parent's actor reads them, or as the parent run received them;
 *   - the child joins the parent's tree under its cap, with its deadline clamped to the parent's;
 *   - it runs its local integrations in its parent's sandbox, or in its own (`workspace`).
 *
 * Only a run whose loop this process hosts launches a child: it is the tool call's own process.
 */

import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { fileLinks, files, runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { isPlainObject } from "@appstrate/core/safe-json";
import { ApiError, conflict, forbidden, invalidRequest } from "../lib/errors.ts";
import { actorFromIds, type Actor } from "../lib/actor.ts";
import { resolveSpaceRole, spacePermissions } from "../lib/space-role.ts";
import { loadSpaceAccessForIds } from "../lib/space-lookup.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { assertConnectionOverridesAllowed } from "../lib/launch-schemas.ts";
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
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { prepareAndExecuteRun, resolveRunPreflight } from "./run-pipeline.ts";
import { runInlinePreflight } from "./inline-run-preflight.ts";
import {
  assertContextFilesFieldAvailable,
  injectContextFiles,
  normalizeContextFileUris,
  triggerInlineRun,
} from "./inline-run.ts";
import { scheduleActorRunSpaces } from "./scheduler.ts";
import { recordAudit } from "./audit.ts";
import {
  hostedRunTreeScope,
  integrationNotHeld,
  packageIdOf,
  skillNotHeld,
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

/** A child run to launch: a named agent of the space, or an inline one. */
export type ChildRunRequest = {
  /** Absent: `shared`. */
  workspace?: ChildWorkspace;
} & (
  | {
      kind: "agent";
      packageId: string;
      version?: string;
      input?: Record<string, unknown>;
      connectionOverrides?: ConnectionOverrides;
    }
  | {
      kind: "inline";
      manifest: unknown;
      prompt: string;
      input?: Record<string, unknown>;
      /** `appfile://` URIs, as `POST /api/runs/inline` takes them. */
      contextFiles?: unknown;
      connectionOverrides?: ConnectionOverrides;
    }
);

/** The parent of a launch: its row as the child needs it, and the scope its loop holds. */
async function loadParent(caller: RunTreeCaller) {
  const [row] = await db
    .select({
      spaceId: runs.spaceId,
      status: runs.status,
      userId: runs.userId,
      endUserId: runs.endUserId,
      payerUserId: runs.payerUserId,
      modelId: runs.modelId,
      resolvedConnections: runs.resolvedConnections,
      resolvedIntegrationVersions: runs.resolvedIntegrationVersions,
    })
    .from(runs)
    .where(and(eq(runs.id, caller.runId), eq(runs.orgId, caller.orgId)))
    .limit(1);
  if (!row || !ACTIVE_RUN_STATUSES.has(row.status)) {
    throw conflict("run_tree_parent_ended", `Run '${caller.runId}' has ended: it launches no run`);
  }
  const hosted = hostedRunTreeScope(caller.runId);
  if (!hosted) {
    throw conflict(
      "run_tree_parent_not_hosted",
      "Only a run the platform executes launches child runs; this run executes elsewhere.",
    );
  }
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

/** What the actor holds in the space: nothing once it lost it. */
async function actorPermissions(
  actor: Actor,
  orgId: string,
  spaceId: string,
): Promise<ReadonlySet<string>> {
  if (actor.type === "end_user") {
    // An end-user runs agents of a space it belongs to (as a schedule it created does) and reads
    // its own files there; it composes none.
    const member = await scheduleActorRunSpaces(actor, orgId, [spaceId]);
    return new Set(member.has(spaceId) ? ["agents:run", FILE_CONTENT_GRANT] : []);
  }
  const [snapshot] = await loadSpaceAccessForIds([spaceId], orgId, actor.id);
  if (snapshot?.orgRole == null) return new Set();
  return spacePermissions(
    resolveSpaceRole(
      snapshot.orgRole,
      snapshot.space,
      snapshot.member,
      actor.id,
      snapshot.personalDefault,
    ),
  );
}

function assertActorMay(
  held: ReadonlySet<string>,
  needed: readonly ("agents:run" | "agents:write")[],
): void {
  const missing = needed.find((permission) => !held.has(permission));
  if (missing) {
    throw forbidden(
      `The actor of this run does not hold '${missing}' in its space: it cannot launch this child run.`,
    );
  }
}

/**
 * The files the parent's actor may give the child: those it reads in the run's space, and those the
 * parent run itself received, which may live in another space (a chat upload lives in its author's
 * personal one). The container ACL applies to both.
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
      const received = await db
        .select({ id: files.id, spaceId: files.spaceId })
        .from(fileLinks)
        .innerJoin(files, eq(files.id, fileLinks.fileId))
        .where(
          and(
            eq(fileLinks.orgId, orgId),
            eq(fileLinks.consumerRunId, caller.runId),
            inArray(files.id, [...ids]),
            ne(files.spaceId, spaceId),
          ),
        );
      const receivedIds = new Set(received.map((file) => file.id));
      const read = new Set([FILE_CONTENT_GRANT]);
      const [inSpace, elsewhere] = await Promise.all([
        resolveFilesAcrossSpaces(
          orgId,
          actor,
          ids.filter((id) => !receivedIds.has(id)),
          { grants: [{ spaceId, permissions: held }] },
        ),
        resolveFilesAcrossSpaces(orgId, actor, [...receivedIds], {
          grants: received.map((file) => ({ spaceId: file.spaceId, permissions: read })),
        }),
      ]);
      return [...inSpace, ...elsewhere];
    },
  };
}

/** Where the child's local integrations run, as the pipeline judges it. */
function childWorkspace(
  parent: Awaited<ReturnType<typeof loadParent>>,
  request: ChildRunRequest,
): RunTreeLaunch["workspace"] {
  return request.workspace === "separate"
    ? { mode: "separate" }
    : { mode: "shared", sandbox: parent.hosted.sandbox ?? null };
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

async function launchNamedChild(
  caller: RunTreeCaller,
  parent: Awaited<ReturnType<typeof loadParent>>,
  request: Extract<ChildRunRequest, { kind: "agent" }>,
): Promise<{ runId: string; packageId: string }> {
  const { orgId } = caller;
  const { spaceId, actor } = parent;
  const held = await actorPermissions(actor, orgId, spaceId);
  assertActorMay(held, ["agents:run"]);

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
  const settings = await getPackageSettingsInForce({ orgId, spaceId }, agent.id);
  assertConnectionOverridesAllowed(
    effective.manifest as unknown as Record<string, unknown>,
    request.connectionOverrides,
  );
  const launchOverrides = toLaunchOverrides(request.connectionOverrides, "run_override");
  const manifestCache: IntegrationManifestCache = new Map();
  await resolveRunPreflight({
    agent: effective,
    versionRef: versionRefOf(overrideVersionLabel),
    spaceId,
    orgId,
    actor,
    launchOverrides,
    manifestCache,
  });

  const runId = `run_${crypto.randomUUID()}`;
  const parsed = await withInputFiles(runId, async () => {
    const inputSchema = effective.manifest.input?.schema;
    const input = await resolveRunInput(
      childInputCaller(caller, parent, held),
      { input: request.input },
      runId,
      inputSchema ? asJSONSchemaObject(inputSchema) : undefined,
      { editorDefaults: settings.values, lockedFields: settings.locked },
    );
    await prepareAndExecuteRun({
      runId,
      agent: effective,
      orgId,
      actor,
      payerUserId: parent.payerUserId,
      input: input.input ?? null,
      files: input.uploadedFiles,
      pendingFiles: input.pendingFiles,
      consumedFileIds: input.consumedFiles?.map((file) => file.id),
      modelIds: settings.modelIds,
      generationConfig: settings.generationConfig,
      runSize: settings.runSize,
      overrideVersionLabel,
      spaceId,
      launchOrigin: { runId: caller.runId, toolCallId: caller.toolCallId },
      runTree: {
        parentRunId: caller.runId,
        parentDeadlineAt: parent.hosted.deadlineAt,
        parentScope: null,
        workspace: childWorkspace(parent, request),
      },
      launchOverrides,
      manifestCache,
    });
    return input;
  });
  await auditLaunch(caller, parent, runId, parsed, {
    packageId: agent.id,
    versionLabel: overrideVersionLabel ?? null,
  });
  return { runId, packageId: agent.id };
}

async function launchInlineChild(
  caller: RunTreeCaller,
  parent: Awaited<ReturnType<typeof loadParent>>,
  request: Extract<ChildRunRequest, { kind: "inline" }>,
): Promise<{ runId: string; packageId: string }> {
  const { orgId } = caller;
  const { spaceId, actor } = parent;
  const held = await actorPermissions(actor, orgId, spaceId);
  assertActorMay(held, ["agents:write", "agents:run"]);

  const parentScope: RunTreeScope = {
    integrationVersions: parent.resolvedIntegrationVersions ?? {},
    tools: parent.hosted.tools,
    skills: parent.hosted.skills,
    connections: parent.resolvedConnections,
  };
  const body: InlineRunBody = {
    manifest: request.manifest,
    prompt: request.prompt,
    ...(request.input ? { input: request.input } : {}),
    connection_overrides: imposedConnections(
      request.manifest,
      parentScope,
      request.connectionOverrides,
    ),
    // The parent's model, as a conversation gives its own to the inline runs it launches.
    ...(parent.modelId ? { modelId: parent.modelId } : {}),
  };
  const parentSkills = new Set([...parentScope.skills].map(packageIdOf));
  const preflight = await runInlinePreflight({
    orgId,
    spaceId,
    actor,
    body,
    // What the parent holds, the child may depend on: the rest is refused before readiness.
    authorizeDependencies: async (manifest) => {
      const integration = dependencyIds(manifest, "integrations").find(
        (id) => !parentScope.integrationVersions[id],
      );
      if (integration) throw integrationNotHeld(integration);
      const skill = dependencyIds(manifest, "skills").find((id) => !parentSkills.has(id));
      if (skill) throw skillNotHeld(skill);
    },
  });

  assertContextFilesFieldAvailable(preflight.manifest, request.input);
  const { manifest, inputPatch } = injectContextFiles(
    preflight.manifest,
    normalizeContextFileUris(request.contextFiles),
  );

  const runId = `run_${crypto.randomUUID()}`;
  const { packageId, parsed } = await withInputFiles(runId, async () => {
    const input = await resolveRunInput(
      childInputCaller(caller, parent, held),
      { input: request.input },
      runId,
      manifest.input?.schema ? asJSONSchemaObject(manifest.input.schema) : undefined,
      { injectedInput: inputPatch },
    );
    const launched = await triggerInlineRun({
      orgId,
      spaceId,
      actor,
      payerUserId: parent.payerUserId,
      runId,
      preflight: { ...preflight, manifest },
      parsed: input,
      launchOrigin: { runId: caller.runId, toolCallId: caller.toolCallId },
      runTree: {
        parentRunId: caller.runId,
        parentDeadlineAt: parent.hosted.deadlineAt,
        parentScope,
        workspace: childWorkspace(parent, request),
      },
    });
    return { packageId: launched.packageId, parsed: input };
  });
  await auditLaunch(caller, parent, runId, parsed, { packageId, versionLabel: null });
  return { runId, packageId };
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
    ...(parsed.consumedFiles ?? []).map((file) => ({
      ...by,
      action: "file.consumed",
      resourceType: "file",
      resourceId: file.id,
      after: { runId, fileSpaceId: file.spaceId },
    })),
  ]);
}

/** Launch a child of the calling run; resolves once its row exists and its loop is dispatched. */
export async function launchChildRun(
  caller: RunTreeCaller,
  request: ChildRunRequest,
): Promise<{ runId: string; packageId: string }> {
  const parent = await loadParent(caller);
  return request.kind === "agent"
    ? launchNamedChild(caller, parent, request)
    : launchInlineChild(caller, parent, request);
}
