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
 *   - the child joins the parent's tree under its cap, with its deadline clamped to the parent's.
 *
 * Only a run whose loop this process hosts launches a child: it is the tool call's own process.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import { isPlainObject } from "@appstrate/core/safe-json";
import { ApiError, conflict, forbidden, invalidRequest, validationFailed } from "../lib/errors.ts";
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
import { resolveAndValidateScheduleInput } from "./input-resolution.ts";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { prepareAndExecuteRun, resolveRunPreflight } from "./run-pipeline.ts";
import { runInlinePreflight } from "./inline-run-preflight.ts";
import { triggerInlineRun } from "./inline-run.ts";
import { scheduleActorRunSpaces } from "./scheduler.ts";
import { recordAudit } from "./audit.ts";
import {
  hostedRunTreeScope,
  integrationNotHeld,
  packageIdOf,
  skillNotHeld,
  type RunTreeScope,
} from "./run-tree.ts";

/** The run calling `start_run`, and the call. */
export interface RunTreeCaller {
  runId: string;
  orgId: string;
  toolCallId: string;
}

/** A child run to launch: a named agent of the space, or an inline one. */
export type ChildRunRequest =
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
      connectionOverrides?: ConnectionOverrides;
    };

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

/** The first of `needed` the actor does not hold in the space, or null. */
async function missingPermission(
  actor: Actor,
  orgId: string,
  spaceId: string,
  needed: readonly ("agents:run" | "agents:write")[],
): Promise<string | null> {
  if (actor.type === "end_user") {
    // An end-user runs agents of a space it belongs to (as a schedule it created does); it
    // composes none.
    if (needed.includes("agents:write")) return "agents:write";
    const runs = await scheduleActorRunSpaces(actor, orgId, [spaceId]);
    return runs.has(spaceId) ? null : "agents:run";
  }
  const [snapshot] = await loadSpaceAccessForIds([spaceId], orgId, actor.id);
  const held =
    snapshot?.orgRole != null
      ? spacePermissions(
          resolveSpaceRole(
            snapshot.orgRole,
            snapshot.space,
            snapshot.member,
            actor.id,
            snapshot.personalDefault,
          ),
        )
      : new Set<string>();
  return needed.find((permission) => !held.has(permission)) ?? null;
}

async function assertActorMay(
  actor: Actor,
  orgId: string,
  spaceId: string,
  needed: readonly ("agents:run" | "agents:write")[],
): Promise<void> {
  const missing = await missingPermission(actor, orgId, spaceId, needed);
  if (missing) {
    throw forbidden(
      `The actor of this run does not hold '${missing}' in its space: it cannot launch this child run.`,
    );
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
  await assertActorMay(actor, orgId, spaceId, ["agents:run"]);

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
  const input = resolveAndValidateScheduleInput({
    inputSchema: effective.manifest.input?.schema,
    editorDefaults: settings.values,
    lockedFields: settings.locked,
    input: request.input,
  });
  if (input.errors) {
    throw validationFailed(
      input.errors.map((e) => ({
        field: e.field ? `input.${e.field}` : "input",
        code: "invalid_input",
        title: "Invalid Input",
        message: e.message,
      })),
    );
  }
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
  await prepareAndExecuteRun({
    runId,
    agent: effective,
    orgId,
    actor,
    payerUserId: parent.payerUserId,
    input: input.resolved,
    modelIds: settings.modelIds,
    generationConfig: settings.generationConfig,
    runSize: settings.runSize,
    overrideVersionLabel,
    spaceId,
    launchOrigin: { runId: caller.runId, toolCallId: caller.toolCallId },
    runTree: { parentDeadlineAt: parent.hosted.deadlineAt, parentScope: null },
    launchOverrides,
    manifestCache,
  });
  await auditLaunch(caller, parent, runId, {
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
  await assertActorMay(actor, orgId, spaceId, ["agents:write", "agents:run"]);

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

  const runId = `run_${crypto.randomUUID()}`;
  const { packageId } = await triggerInlineRun({
    orgId,
    spaceId,
    actor,
    payerUserId: parent.payerUserId,
    runId,
    preflight,
    parsed: preflight.effectiveInput ? { input: preflight.effectiveInput } : {},
    launchOrigin: { runId: caller.runId, toolCallId: caller.toolCallId },
    runTree: { parentDeadlineAt: parent.hosted.deadlineAt, parentScope },
  });
  await auditLaunch(caller, parent, runId, { packageId, versionLabel: null });
  return { runId, packageId };
}

/** `run.triggered`, as the run routes record it, for the parent's actor. */
async function auditLaunch(
  caller: RunTreeCaller,
  parent: Awaited<ReturnType<typeof loadParent>>,
  runId: string,
  after: { packageId: string; versionLabel: string | null },
): Promise<void> {
  await recordAudit({
    orgId: caller.orgId,
    spaceId: parent.spaceId,
    actorType: parent.actor.type,
    actorId: parent.actor.id,
    action: "run.triggered",
    resourceType: "run",
    resourceId: runId,
    after: { ...after, origin: "platform", parentRunId: caller.runId },
  });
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
