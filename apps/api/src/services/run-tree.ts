// SPDX-License-Identifier: Apache-2.0

/**
 * Run trees: a run the platform hosts launches child runs with the native `start_run` tool of
 * `@appstrate/platform` (`run-tree-launch.ts`). A child records its parent (`runs.origin_run_id`)
 * and its tree's root (`runs.root_run_id`); `createRun` admits it under the tree's cap.
 *
 * This module holds the tree's rules that are not the admission's:
 *   - what a hosted run gives a child: its deadline, its capabilities and the sandbox it shares
 *     (`run-loop/shared-sandbox.ts`, which judges what may share it), held in memory while its loop
 *     runs (the child is launched from the parent's own tool call, so in its process);
 *   - the scope an inline child may hold, judged against its parent's;
 *   - the child's deadline, clamped to its parent's;
 *   - the end of a run cancelling its living children, and the sweep of a living child whose
 *     parent ended anyway.
 */

import { and, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { activeRunStatusValues, type TerminalRunStatus } from "@appstrate/core/run-status";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { ApiError } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import type { ResolvedIntegrationVersionMap } from "./integration-service.ts";
import { cancelRun } from "./run-cancel.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";
import type { SharedSandbox } from "./run-loop/shared-sandbox.ts";
import type { RunTreeWatch } from "./run-tree-watch.ts";

/** A run's tools per integration: the names it may call, or `"*"` for every tool served. */
type ToolHoldings = ReadonlyMap<string, ReadonlySet<string> | "*">;

/** What a run the platform hosts gives a child it launches, while its loop runs. */
export interface HostedRunTreeScope {
  /** Epoch milliseconds at which the run's own loop times out. */
  deadlineAt: number;
  /** The skills of its bundle, as `@scope/name@version`. */
  skills: ReadonlySet<string>;
  /** The tools it holds, per integration it starts with. */
  tools: ToolHoldings;
  /** Its seat at the run gate, given back while a `start_run` call waits. */
  seat: Pick<RunSeat, "whileWaiting">;
  /** The children whose ends it is told. */
  children: Pick<RunTreeWatch, "launch">;
  /** The sandbox its children share: its own, or the one it was itself launched to share. */
  sandbox?: SharedSandbox;
}

/** Whether `held` holds `tool` of `integrationId`. */
export function holdsTool(held: ToolHoldings, integrationId: string, tool: string): boolean {
  const tools = held.get(integrationId);
  return tools === "*" || tools?.has(tool) === true;
}

const hostedScopes = new Map<string, HostedRunTreeScope>();

/** Hold `scope` for the hosted run `runId` until the returned release is called. */
export function holdRunTreeScope(runId: string, scope: HostedRunTreeScope): () => void {
  hostedScopes.set(runId, scope);
  return () => {
    if (hostedScopes.get(runId) === scope) hostedScopes.delete(runId);
  };
}

/** The scope of a run whose loop this process hosts, or undefined. */
export function hostedRunTreeScope(runId: string): HostedRunTreeScope | undefined {
  return hostedScopes.get(runId);
}

/** The skills of a bundle, as `@scope/name@version`. */
export function bundleSkills(bundle: Bundle): Set<string> {
  const skills = new Set<string>();
  for (const [identity, pkg] of bundle.packages) {
    if (identity !== bundle.root && pkg.manifest.type === "skill") skills.add(identity);
  }
  return skills;
}

/**
 * The tools a run's spawn specs expose, per integration, less those the space blocks or the
 * manifest hides; no allowlist exposes every tool.
 */
export function specTools(specs: readonly IntegrationSpawnSpec[]): ToolHoldings {
  const tools = new Map<string, Set<string> | "*">();
  for (const spec of specs) {
    const held = tools.get(spec.integrationId);
    if (held === "*") continue;
    if (spec.toolAllowlist === undefined) {
      tools.set(spec.integrationId, "*");
      continue;
    }
    const names = held ?? new Set<string>();
    const withheld = new Set([...(spec.blockedTools ?? []), ...(spec.hiddenTools ?? [])]);
    for (const name of spec.toolAllowlist) if (!withheld.has(name)) names.add(name);
    tools.set(spec.integrationId, names);
  }
  return tools;
}

/** Everything an inline child's scope is judged on, the parent's and the child's alike. */
export interface RunTreeScope {
  /** The integrations the run declares, at the versions it resolved. */
  integrationVersions: ResolvedIntegrationVersionMap;
  tools: ToolHoldings;
  skills: ReadonlySet<string>;
  /** The connections bound per integration; null when the run binds none. */
  connections: ResolvedConnectionMap | null;
}

/**
 * What a child's launch carries into the run pipeline: its parent's deadline, for an inline child
 * the parent's scope it is judged against (null for a named agent, which has its own), and where
 * its local integrations run.
 */
export interface RunTreeLaunch {
  parentRunId: string;
  parentDeadlineAt: number;
  parentScope: RunTreeScope | null;
  /** `shared`: in `sandbox`, null when the parent has none to share; `separate`: in its own. */
  workspace: { mode: "shared"; sandbox: SharedSandbox | null } | { mode: "separate" };
}

function sameVersion(
  a: ResolvedIntegrationVersionMap[string],
  b: ResolvedIntegrationVersionMap[string],
): boolean {
  return a.source === b.source && a.version === b.version;
}

/** The package id of a `@scope/name@version` identity. */
export function packageIdOf(identity: string): string {
  return identity.slice(0, identity.lastIndexOf("@"));
}

/** The refusal of a child declaring an integration its parent does not. */
export function integrationNotHeld(id: string): ApiError {
  return new ApiError({
    status: 403,
    code: "run_tree_integration_not_held",
    title: "Forbidden",
    detail: `The child run declares the integration '${id}', which this run does not: a child run holds only what its parent holds.`,
  });
}

/** The refusal of a child using a skill its parent does not. */
export function skillNotHeld(id: string): ApiError {
  return new ApiError({
    status: 403,
    code: "run_tree_skill_not_held",
    title: "Forbidden",
    detail: `The child run uses the skill '${id}', which this run does not: a child run holds only its parent's skills.`,
  });
}

/**
 * The refusal of an inline child holding what its parent does not, or null. Judged in this order:
 *
 * | the child                                    | its parent                           | verdict     |
 * | -------------------------------------------- | ------------------------------------ | ----------- |
 * | declares integration I                       | does not declare I                   | integration |
 * | resolved I at version/source V               | resolved I at another                | version     |
 * | starts with I, its tools T (or every tool)   | starts without I                     | tool        |
 * | starts with every tool of I                  | holds a list of I's tools            | tool        |
 * | holds tool t of I                            | does not hold t                      | tool        |
 * | is bound to connection C for I               | is not bound to C for I              | connection  |
 * | has skill S at version V                     | has S at another version             | version     |
 * | has skill S                                  | does not have S                      | skill       |
 *
 * Anything else passes: an integration the child declares and starts without gives it nothing.
 */
export function childScopeRefusal(parent: RunTreeScope, child: RunTreeScope): ApiError | null {
  for (const [id, resolved] of Object.entries(child.integrationVersions)) {
    const held = parent.integrationVersions[id];
    if (!held) return integrationNotHeld(id);
    if (!sameVersion(held, resolved)) {
      return new ApiError({
        status: 403,
        code: "run_tree_version_mismatch",
        title: "Forbidden",
        detail: `The child run resolves '${id}' at ${resolved.version ?? resolved.source}, this run at ${held.version ?? held.source}: a child run uses its parent's versions.`,
      });
    }
  }
  for (const [id, tools] of child.tools) {
    const held = parent.tools.get(id);
    const missing =
      held === undefined
        ? ((tools === "*" ? "*" : [...tools][0]) ?? "*")
        : held === "*"
          ? undefined
          : tools === "*"
            ? "*"
            : [...tools].find((name) => !held.has(name));
    if (missing !== undefined) {
      return new ApiError({
        status: 403,
        code: "run_tree_tool_not_held",
        title: "Forbidden",
        detail:
          missing === "*"
            ? `The child run selects every tool of '${id}', which this run does not hold: select only tools this run holds.`
            : `The child run selects the tool '${missing}' of '${id}', which this run does not hold: a child run holds only its parent's tools.`,
      });
    }
  }
  for (const [id, bound] of Object.entries(child.connections ?? {})) {
    const held = new Set((parent.connections?.[id] ?? []).map((c) => c.connectionId));
    const foreign = bound.find((c) => !held.has(c.connectionId));
    if (foreign) {
      return new ApiError({
        status: 403,
        code: "run_tree_connection_not_held",
        title: "Forbidden",
        detail: `The child run is bound to the connection '${foreign.label}' of '${id}', which this run is not: a child run uses its parent's connections.`,
      });
    }
  }
  const parentSkillIds = new Map([...parent.skills].map((s) => [packageIdOf(s), s]));
  for (const skill of child.skills) {
    if (parent.skills.has(skill)) continue;
    const held = parentSkillIds.get(packageIdOf(skill));
    if (held) {
      return new ApiError({
        status: 403,
        code: "run_tree_version_mismatch",
        title: "Forbidden",
        detail: `The child run resolves the skill ${skill}, this run ${held}: a child run uses its parent's versions.`,
      });
    }
    return skillNotHeld(packageIdOf(skill));
  }
  return null;
}

/** The child's timeout, in seconds: its own, or what remains of its parent's run if shorter. */
export function clampChildTimeout(
  ownTimeoutSeconds: number,
  parentDeadlineAt: number,
  now: number = Date.now(),
): number {
  const remaining = Math.floor((parentDeadlineAt - now) / 1000);
  if (remaining < 1) {
    throw new ApiError({
      status: 409,
      code: "run_tree_deadline_passed",
      title: "Conflict",
      detail: "This run has no time left to give a child run: it is about to time out.",
    });
  }
  return Math.min(ownTimeoutSeconds, remaining);
}

/**
 * Cancel the living children `run` launched with `start_run`, on every terminal status: a loop
 * waits for its children before it succeeds, but a launch racing its end leaves one. Through the run cancel every other
 * door uses: each child's own end cancels its own children in turn, wherever it runs (the abort
 * reaches the instance hosting it). Never rejects: a child it cannot cancel is logged, and its
 * deadline, never past its parent's, still ends it.
 */
export async function cancelLivingChildren(
  run: { id: string; orgId: string },
  status: TerminalRunStatus,
): Promise<void> {
  try {
    const children = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.orgId, run.orgId),
          eq(runs.originRunId, run.id),
          isNotNull(runs.rootRunId),
          inArray(runs.status, [...activeRunStatusValues]),
        ),
      );
    await Promise.all(
      children.map(({ id }) =>
        cancelRun(id, `Cancelled: its parent run ${run.id} ended (${status})`).catch((err) => {
          logger.warn("run tree: a child run could not be cancelled", {
            runId: id,
            parentRunId: run.id,
            error: getErrorMessage(err),
          });
        }),
      ),
    );
  } catch (err) {
    logger.error("run tree: listing a run's living children failed", {
      runId: run.id,
      error: getErrorMessage(err),
    });
  }
}

/** The living runs of a tree whose parent has ended, at most `limit`. */
export async function listOrphanedTreeRuns(executor: Pick<typeof db, "select">, limit: number) {
  const parent = alias(runs, "parent");
  return executor
    .select({ id: runs.id, parentRunId: parent.id, parentStatus: parent.status })
    .from(runs)
    .innerJoin(parent, and(eq(parent.id, runs.originRunId), eq(parent.orgId, runs.orgId)))
    .where(
      and(
        isNotNull(runs.rootRunId),
        inArray(runs.status, [...activeRunStatusValues]),
        notInArray(parent.status, [...activeRunStatusValues]),
      ),
    )
    .limit(limit);
}

/**
 * Cancel the living runs of a tree whose parent has ended: a child outlives its parent when the
 * cancel of its parent's end did not land (the process died first, a cancel failed). Run by the
 * watchdog's tick, which lists them under its lock. Returns how many it cancelled.
 */
export async function cancelOrphanedTreeRuns(
  orphans: Awaited<ReturnType<typeof listOrphanedTreeRuns>>,
): Promise<number> {
  let cancelled = 0;
  for (const orphan of orphans) {
    try {
      const done = await cancelRun(
        orphan.id,
        `Cancelled: its parent run ${orphan.parentRunId} ended (${orphan.parentStatus})`,
      );
      if (done) cancelled += 1;
    } catch (err) {
      logger.warn("run tree: an orphaned child run could not be cancelled", {
        runId: orphan.id,
        parentRunId: orphan.parentRunId,
        error: getErrorMessage(err),
      });
    }
  }
  return cancelled;
}
