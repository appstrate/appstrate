// SPDX-License-Identifier: Apache-2.0

/**
 * Run trees: a run the platform hosts launches child runs with the native `start_run` tool of
 * `@appstrate/platform` (`run-tree-launch.ts`). A child records its parent (`runs.origin_run_id`)
 * and its tree's root (`runs.root_run_id`); `createRun` admits it under the tree's cap.
 *
 * The tree's other rules are here: what a hosted run gives a child, the scope an inline child may
 * hold, a child's deadline, and the cancel of the children a run leaves when it ends.
 */

import { and, eq, inArray, isNotNull, notInArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import {
  activeRunStatusValues,
  type RunStatus,
  type TerminalRunStatus,
} from "@appstrate/core/run-status";
import { describeApiAccess, type ApiAccess } from "@appstrate/core/api-access";
import {
  API_META_KEY,
  APPSTRATE_TOOL_NAMES,
  PLATFORM_INTEGRATION_ID,
  platformToolName,
  type ResolvedConnectionMap,
} from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { TOOLS_WILDCARD } from "@appstrate/core/dependencies";
import { asRecord, isPlainObject } from "@appstrate/core/safe-json";
import type { LaunchOrigin } from "../lib/internal-dispatch.ts";
import { skillsFromBundle, type Bundle } from "@appstrate/afps-runtime/bundle";
import { ApiError, conflict } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import type { ResolvedIntegrationVersionMap } from "./integration-service.ts";
import { cancelRun } from "./run-cancel.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";
import type { SharedSandbox } from "./run-loop/shared-sandbox.ts";
import { apiToolNames } from "./run-loop/tool-sources/exposure.ts";
import type { launchChildRun } from "./run-tree-launch.ts";
import type { RunTreeWatch } from "./run-tree-watch.ts";

/** Every tool an integration serves, but those withheld from the run (`specTools`). */
interface AllToolsBut {
  withheld: ReadonlySet<string>;
}

/** A run's tools of one integration: the names it may call, or `"*"` for every tool served. */
type HeldTools = ReadonlySet<string> | "*" | AllToolsBut;
type ToolHoldings = ReadonlyMap<string, HeldTools>;

/** The limit on a run's `api_call`, per integration that serves it one: `{}` is no limit. */
type ApiAccessHoldings = ReadonlyMap<string, ApiAccess>;

/**
 * What a loop this process hosts, a run's or a chat message's, holds of its integrations: what an
 * inline run it launches is completed from and judged on.
 */
interface LoopHoldings {
  tools: ToolHoldings;
  apiAccess: ApiAccessHoldings;
  /** Its manifest's `integrations_configuration`; a message has none to give. */
  configuration?: Record<string, unknown>;
}

/** What a hosted run gives a child, held in memory while its loop runs. */
export interface HostedRunTreeScope extends LoopHoldings {
  /** Epoch milliseconds at which the run's loop started. */
  launchedAt: number;
  /** Epoch milliseconds at which the run's own loop times out. */
  deadlineAt: number;
  /** Its launch's payer, its children's too; the row names one only when their connection serves. */
  payerUserId: string | null;
  /** Every skill identity of its bundle: a skill may be there at several versions. */
  skills: ReadonlySet<string>;
  /**
   * The skills its system prompt gives its agent, whole (`loaded`) or by name. By package id, at
   * the version it uses.
   */
  agentSkills: ReadonlyMap<string, { version: string; loaded: boolean }>;
  configuration: Record<string, unknown>;
  /** Its seat at the run gate, given back while a `start_run` call waits. */
  seat: Pick<RunSeat, "whileWaiting" | "heldSince">;
  children: Pick<RunTreeWatch, "launch" | "cancel">;
  /** Launches one: the pipeline that launched this run hands it down (`run-pipeline.ts`). */
  launchChild: typeof launchChildRun;
  /** The sandbox its children share: its own, or the one it was itself launched to share. */
  sandbox?: SharedSandbox;
}

function holds(tools: HeldTools, tool: string): boolean {
  if (tools === "*") return true;
  return "withheld" in tools ? !tools.withheld.has(tool) : tools.has(tool);
}

export function holdsTool(held: ToolHoldings, integrationId: string, tool: string): boolean {
  const tools = held.get(integrationId);
  return tools !== undefined && holds(tools, tool);
}

const hostedScopes = new Map<string, HostedRunTreeScope | LoopHoldings>();
const hostedListeners = new Map<string, () => void>();

/** Holds what the loop of `runId` has until the returned release: a run's whole scope, or a message's integrations. */
export function holdRunTreeScope(
  runId: string,
  scope: HostedRunTreeScope | LoopHoldings,
): () => void {
  hostedScopes.set(runId, scope);
  hostedListeners.get(runId)?.();
  return () => {
    if (hostedScopes.get(runId) === scope) hostedScopes.delete(runId);
  };
}

function treeScope(runId: string): HostedRunTreeScope | undefined {
  const scope = hostedScopes.get(runId);
  return scope && "launchChild" in scope ? scope : undefined;
}

const notHosted = (): ApiError =>
  conflict(
    "run_tree_parent_not_hosted",
    "Only a run the platform executes launches child runs; this run executes elsewhere.",
  );

/** The scope of a run whose loop this process hosts; any other run launches no child. */
export function hostedRunTreeScope(runId: string): HostedRunTreeScope {
  const scope = treeScope(runId);
  if (scope) return scope;
  throw notHosted();
}

/** What the loop of `runId` holds, a message's too; refused for one this process does not host. */
export function loopHoldings(runId: string): LoopHoldings {
  const held = hostedScopes.get(runId);
  if (held) return held;
  throw notHosted();
}

/** Whether the loop of `runId` holds the platform's `tool`; not one this process does not host. */
export function loopHoldsPlatformTool(runId: string, tool: string): boolean {
  const held = hostedScopes.get(runId);
  return held !== undefined && holdsTool(held.tools, PLATFORM_INTEGRATION_ID, tool);
}

/** Whether the loop of `runId` holds a tool of `integrationId`; not one this process does not host. */
export function loopHoldsIntegration(runId: string, integrationId: string): boolean {
  const tools = hostedScopes.get(runId)?.tools.get(integrationId);
  return tools instanceof Set ? tools.size > 0 : tools !== undefined;
}

/**
 * Calls `listener` once the loop of `runId` runs in this process, now if it does: a child waits for
 * its slot first. One listener per run, its parent's watch.
 */
export function onRunHosted(runId: string, listener: () => void): () => void {
  hostedListeners.set(runId, listener);
  if (hostedScopes.has(runId)) listener();
  return () => hostedListeners.delete(runId);
}

/** Since when `runId` holds its slot; `undefined` while it holds none, or is not hosted here. */
export const slotHeldSince = (runId: string): number | undefined =>
  treeScope(runId)?.seat.heldSince();

/** The seconds a run has left; `undefined` when this process does not host it. */
export function hostedSecondsLeft(runId: string): number | undefined {
  const scope = treeScope(runId);
  return scope && secondsLeft(Infinity, scope.deadlineAt);
}

export function bundleSkills(bundle: Bundle): Set<string> {
  const skills = new Set<string>();
  for (const [identity, pkg] of bundle.packages) {
    if (identity !== bundle.root && pkg.manifest.type === "skill") skills.add(identity);
  }
  return skills;
}

export function agentSkills(bundle: Bundle): HostedRunTreeScope["agentSkills"] {
  const told = skillsFromBundle(bundle);
  const skills = new Map<string, { version: string; loaded: boolean }>();
  for (const { packageId, version } of told.loaded)
    skills.set(packageId, { version, loaded: true });
  for (const { packageId, version } of told.announced)
    skills.set(packageId, { version, loaded: false });
  return skills;
}

const allToolsBut = (names: readonly string[]): HeldTools =>
  names.length > 0 ? { withheld: new Set(names) } : "*";

/** The tools held through `a` or `b`: only what both withhold is withheld. */
function eitherTools(a: HeldTools, b: HeldTools): HeldTools {
  if (a === "*" || b === "*") return "*";
  if ("withheld" in a) return allToolsBut([...a.withheld].filter((name) => !holds(b, name)));
  if ("withheld" in b) return eitherTools(b, a);
  return new Set([...a, ...b]);
}

/**
 * The tools a run's specs expose: those listed, less those the space blocks or the manifest hides,
 * those with no approved definition, and the platform's own (`api_call`). No allowlist exposes
 * every tool but those. An integration has one spec per connection, each serving the `api_call` of
 * its own auth alone: the run holds what any of them exposes.
 */
export function specTools(specs: readonly IntegrationSpawnSpec[]): ToolHoldings {
  const tools = new Map<string, HeldTools>();
  for (const spec of specs) {
    const served = apiToolNames(spec);
    const withheld = new Set([
      ...(spec.blockedTools ?? []),
      ...(spec.hiddenTools ?? []),
      ...Object.entries(spec.approvedToolFingerprints ?? {}).flatMap(([name, approved]) =>
        approved.length === 0 ? [name] : [],
      ),
    ]);
    const exposed: HeldTools = spec.toolAllowlist
      ? new Set([...spec.toolAllowlist.filter((name) => !withheld.has(name)), ...served])
      : allToolsBut([...withheld].filter((name) => !served.includes(name)));
    const held = tools.get(spec.integrationId);
    tools.set(spec.integrationId, held ? eitherTools(held, exposed) : exposed);
  }
  return tools;
}

export function specApiAccess(specs: readonly IntegrationSpawnSpec[]): ApiAccessHoldings {
  return new Map(
    specs.flatMap(({ integrationId, apiCalls = [] }) =>
      apiCalls.map(({ apiAccess = {} }) => [integrationId, apiAccess] as const),
    ),
  );
}

/** Everything an inline child's scope is judged on, the parent's and the child's alike. */
export interface RunTreeScope {
  integrationVersions: ResolvedIntegrationVersionMap;
  tools: ToolHoldings;
  apiAccess: ApiAccessHoldings;
  skills: ReadonlySet<string>;
  connections: ResolvedConnectionMap | null;
}

/** The scope an inline run is judged against: its launcher's. */
export interface ParentScope extends RunTreeScope {
  /**
   * Set for an inline run that is not a child in its parent's own space: one a chat message or an
   * operation launches, or a child of another space. Its skills and its versions are then its own,
   * and so are these integrations, which are part of every run (the platform's, the sandbox).
   */
  apart?: ReadonlySet<string>;
}

export interface RunTreeLaunch {
  /** The parent, and the `start_run` call. */
  origin: LaunchOrigin;
  parentDeadlineAt: number;
  /** What an inline child is judged against; null for a named agent, which has its own scope. */
  parentScope: ParentScope | null;
  /** `shared`: in `sandbox`, null when the parent has none to share; `separate`: in its own. */
  workspace: { mode: "shared"; sandbox: SharedSandbox | null } | { mode: "separate" };
}

function sameVersion(
  a: ResolvedIntegrationVersionMap[string],
  b: ResolvedIntegrationVersionMap[string],
): boolean {
  return a.source === b.source && a.version === b.version;
}

/**
 * A tool of an integration the child holds and its parent does not: `"*"` for every tool.
 * `ownSpace`: the child's space may withhold fewer tools than its parent's.
 */
function missingTool(
  held: ReturnType<ToolHoldings["get"]>,
  tools: NonNullable<typeof held>,
  ownSpace: boolean,
): string | undefined {
  const every = tools === "*" || "withheld" in tools;
  if (held === undefined) return (every ? undefined : [...tools][0]) ?? "*";
  if (held !== "*" && !("withheld" in held)) {
    return every ? "*" : [...tools].find((name) => !held.has(name));
  }
  if (!ownSpace || held === "*") return undefined;
  if (!every) return [...tools].find((name) => held.withheld.has(name));
  return [...held.withheld].find((name) => tools === "*" || !tools.withheld.has(name));
}

function packageIdOf(identity: string): string {
  return identity.slice(0, identity.lastIndexOf("@"));
}

/** Whether a manifest's `dependencies` names no package; a malformed one is left to validation. */
function namesNoDependency(dependencies: unknown): boolean {
  if (dependencies === undefined) return true;
  return (
    isPlainObject(dependencies) &&
    Object.values(dependencies).every(
      (table) => isPlainObject(table) && Object.keys(table).length === 0,
    )
  );
}

/**
 * The platform tools a child holds only when its manifest selects them; an inline run never holds
 * those that act in Appstrate (`platformCeilingFor`).
 */
const SELECTED_ONLY: ReadonlySet<string> = new Set([
  "start_run",
  "cancel_run",
  ASK_USER_TOOL_NAME,
  ...APPSTRATE_TOOL_NAMES,
]);

/**
 * An inline child whose manifest names no dependency holds what its parent holds (its integrations,
 * their tools, the skills it is told of); one that names any holds those only. Either way it uses
 * an integration as its parent does: it takes its tools, except those of {@link SELECTED_ONLY}, and
 * the rest of its `integrations_configuration` (`scopes`, not `required`: what the parent cannot
 * run without, its child may), where a field its own sets wins: such a child selects `start_run`
 * there. A skill it inherits that its parent does not load whole is `on_demand`, unless its own
 * `skills_configuration` says otherwise. `drafts`: the parent's dependencies resolved to their
 * working copy.
 */
export function inheritDependencies(
  manifest: Record<string, unknown>,
  parent: Pick<RunTreeScope, "integrationVersions" | "tools"> &
    Pick<HostedRunTreeScope, "configuration" | "agentSkills">,
  drafts: ReadonlySet<string>,
): Record<string, unknown> {
  const own = manifest.integrations_configuration ?? {};
  const ownSkills = manifest.skills_configuration ?? {};
  if (!isPlainObject(own) || !isPlainObject(ownSkills)) return manifest;
  const inheritsAll = namesNoDependency(manifest.dependencies);
  const named = asRecord(asRecord(manifest.dependencies).integrations);
  if (!inheritsAll && Object.keys(named).length === 0) return manifest;

  const integrations: Record<string, string> = {};
  const configuration: Record<string, unknown> = { ...own };
  for (const [id, held] of parent.tools) {
    if (!inheritsAll && !Object.hasOwn(named, id)) continue;
    const tools =
      held === "*" || "withheld" in held
        ? TOOLS_WILDCARD
        : [...held].filter((name) => id !== PLATFORM_INTEGRATION_ID || !SELECTED_ONLY.has(name));
    if (inheritsAll && tools.length === 0 && !Object.hasOwn(own, id)) continue;
    // No version: the definition the platform ships, or a draft.
    integrations[id] = parent.integrationVersions[id]?.version ?? "*";
    const selected = own[id] ?? {};
    const { required: _required, ...inherited } = asRecord(parent.configuration[id]);
    configuration[id] = isPlainObject(selected) ? { ...inherited, tools, ...selected } : selected;
  }
  if (!inheritsAll) return { ...manifest, integrations_configuration: configuration };
  const skills = Object.fromEntries(
    [...parent.agentSkills].map(([id, { version }]) => [id, drafts.has(id) ? "*" : version]),
  );
  const onDemand = [...parent.agentSkills].filter(([, { loaded }]) => !loaded);
  return {
    ...manifest,
    dependencies: { integrations, skills },
    integrations_configuration: configuration,
    skills_configuration: {
      ...Object.fromEntries(onDemand.map(([id]) => [id, { on_demand: true }])),
      ...ownSkills,
    },
  };
}

/** What a launcher does for work that needs more than it holds; one in its parent's space only drops it. */
function remedy({ apart, tools }: Pick<ParentScope, "apart" | "tools">): string {
  if (!apart) return "";
  return holdsTool(tools, PLATFORM_INTEGRATION_ID, "propose_settings")
    ? ` If the work needs it, propose it to the person first, with \`${platformToolName("propose_settings")}\`.`
    : " If the work needs it, say so in your answer.";
}

export function undeclaredByParent(
  parent: Pick<ParentScope, "integrationVersions" | "skills" | "tools" | "apart">,
  integrations: readonly string[],
  skills: readonly string[],
): ApiError | null {
  const integration = integrations.find(
    (id) => !parent.integrationVersions[id] && !parent.apart?.has(id),
  );
  if (integration !== undefined) {
    return new ApiError({
      status: 403,
      code: "run_tree_integration_not_held",
      title: "Forbidden",
      detail:
        `The run declares the integration '${integration}', which you do not have: an inline run ` +
        "holds only what its launcher holds. Remove it from `manifest.dependencies.integrations`." +
        remedy(parent),
    });
  }
  if (parent.apart) return null;
  const held = new Set([...parent.skills].map(packageIdOf));
  const skill = skills.find((id) => !held.has(id));
  if (skill !== undefined) {
    return new ApiError({
      status: 403,
      code: "run_tree_skill_not_held",
      title: "Forbidden",
      detail:
        `The child run uses the skill '${skill}', which this run does not: a child run holds only ` +
        "its parent's skills. Remove it from `manifest.dependencies.skills`.",
    });
  }
  return null;
}

/**
 * The refusal of an inline child holding what its parent does not, judged in this order:
 *
 * | the child                                  | its parent                         | verdict     |
 * | ------------------------------------------ | ---------------------------------- | ----------- |
 * | declares integration I                     | does not declare I                 | integration |
 * | has skill S                                | does not have S                    | skill       |
 * | resolved I at version/source V             | resolved I at another              | version     |
 * | starts with I, its tools T (or every tool) | starts without I                   | tool        |
 * | starts with every tool of I                | holds a list of I's tools          | tool        |
 * | holds tool t of I                          | does not hold t                    | tool        |
 * | calls I's API by any method/uri, or by v   | lists methods/uris without v       | api access  |
 * | is bound to connection C for I             | is not bound to C for I            | connection  |
 * | has skill S at version V                   | has S at another version           | version     |
 *
 * Anything else passes: an integration the child declares and starts without gives it nothing.
 *
 * `parent.apart` drops the skill and version rows, and every row for the integrations it names. It
 * adds one: a child with every tool of I is refused under a parent from which tool t of I is
 * withheld, unless t is withheld from it too.
 */
export function childScopeRefusal(parent: ParentScope, child: RunTreeScope): ApiError | null {
  const { apart } = parent;
  const undeclared = undeclaredByParent(
    parent,
    Object.keys(child.integrationVersions),
    [...child.skills].map(packageIdOf),
  );
  if (undeclared) return undeclared;
  for (const [id, resolved] of apart ? [] : Object.entries(child.integrationVersions)) {
    const held = parent.integrationVersions[id]!;
    if (!sameVersion(held, resolved)) {
      return new ApiError({
        status: 403,
        code: "run_tree_version_mismatch",
        title: "Forbidden",
        detail:
          `The child run resolves '${id}' at ${resolved.version ?? resolved.source}, this run at ` +
          `${held.version ?? held.source}: a child run uses its parent's versions. Change its ` +
          `version in \`manifest.dependencies.integrations["${id}"]\`.`,
      });
    }
  }
  for (const [id, tools] of child.tools) {
    if (apart?.has(id)) continue;
    const held = parent.tools.get(id);
    const missing = missingTool(held, tools, apart !== undefined);
    if (missing !== undefined) {
      const key = `\`manifest.integrations_configuration["${id}"].tools\``;
      return new ApiError({
        status: 403,
        code: "run_tree_tool_not_held",
        title: "Forbidden",
        detail:
          held === undefined
            ? `The run uses the integration '${id}', which you started without: an inline run holds only what its launcher holds. Remove it from \`manifest.dependencies.integrations\`.`
            : missing === "*"
              ? `The run selects every tool of '${id}', which you do not hold. List in ${key} only tools you hold.` +
                remedy(parent)
              : (tools instanceof Set
                  ? `The run selects the tool '${missing}' of '${id}', which you do not hold: an inline run holds only its launcher's tools. Remove it from ${key}${
                      held instanceof Set ? `, or leave ${key} out to give the run your tools` : ""
                    }.`
                  : `The run holds every tool of '${id}', '${missing}' among them, which is withheld from you and not in its space: an inline run holds only its launcher's tools. List in ${key} the tools the run needs, without that one.`) +
                remedy(parent),
      });
    }
  }
  for (const [id, access] of child.apiAccess) {
    if (apart?.has(id)) continue;
    const held = parent.apiAccess.get(id);
    const wider = (["methods", "uris"] as const).find((axis) => {
      const allowed: readonly string[] | undefined = held ? held[axis] : [];
      const asked: readonly string[] | undefined = access[axis];
      return allowed !== undefined && !asked?.every((value) => allowed.includes(value));
    });
    if (wider !== undefined) {
      const key = `manifest.integrations_configuration["${id}"]`;
      const narrowed = held?.[wider]?.length
        ? `In \`${key}._meta["${API_META_KEY}"]\`, give only \`${wider}\` listed here, written the ` +
          `same, or leave \`${wider}\` out to take yours. Otherwise select`
        : "Select";
      return new ApiError({
        status: 403,
        code: "run_tree_api_access_not_held",
        title: "Forbidden",
        detail:
          `The run's \`api_call\` of '${id}' goes past yours on \`${wider}\`: yours ` +
          `${held ? describeApiAccess(held) : "does not exist"}. ${narrowed} no \`api_call\` or ` +
          `\`api_upload\` in \`${key}.tools\`.` +
          remedy(parent),
      });
    }
  }
  for (const [id, bound] of Object.entries(child.connections ?? {})) {
    if (apart?.has(id)) continue;
    const held = new Set((parent.connections?.[id] ?? []).map((c) => c.connectionId));
    const foreign = bound.find((c) => !held.has(c.connectionId));
    if (foreign) {
      return new ApiError({
        status: 403,
        code: "run_tree_connection_not_held",
        title: "Forbidden",
        detail:
          `The run is bound to the connection '${foreign.label}' of '${id}', which you are not: ` +
          "an inline run uses its launcher's connections. Remove it from " +
          `\`connection_overrides["${id}"]\`.` +
          (apart
            ? held.size > 0
              ? " If you did not name it there, its space gives this connection to every " +
                "run: launch it in another space."
              : " If you did not name it there, you use this integration without an account and " +
                "its space has one for it: launch it in a space that has none."
            : ""),
      });
    }
  }
  if (apart) return null;
  const parentSkillIds = new Map([...parent.skills].map((s) => [packageIdOf(s), s]));
  const skill = [...child.skills].find((identity) => !parent.skills.has(identity));
  if (skill !== undefined) {
    const id = packageIdOf(skill);
    return new ApiError({
      status: 403,
      code: "run_tree_version_mismatch",
      title: "Forbidden",
      detail:
        `The child run resolves the skill ${skill}, this run ${parentSkillIds.get(id)}: a child run ` +
        `uses its parent's versions. Change its version in \`manifest.dependencies.skills["${id}"]\`.`,
    });
  }
  return null;
}

/** What a parent keeps once its children are out of time: a turn to conclude in. */
const PARENT_CONCLUSION_MS = 10_000;

/** When a child's loop ends at the latest; refused when that leaves it no time. */
export function childDeadline(parentDeadlineAt: number, now: number = Date.now()): number {
  const deadlineAt = parentDeadlineAt - PARENT_CONCLUSION_MS;
  if (secondsLeft(Infinity, deadlineAt, now) > 0) return deadlineAt;
  throw new ApiError({
    status: 409,
    code: "run_tree_deadline_passed",
    title: "Conflict",
    detail:
      "This run has no time left to give a child run: it is about to time out, and a child run " +
      `ends ${PARENT_CONCLUSION_MS / 1000} seconds before its parent at the latest.`,
  });
}

/** A child's timeout is in whole seconds, counted from its start: its deadline is a little off. */
const DEADLINE_ROUNDING_MS = 2_000;

/**
 * When a child has a tenth of its own time left. `undefined` when it ends by the deadline its parent
 * gives any child, of which the parent needs no telling, or when either is not hosted here.
 */
export function childDeadlineAlertAt(childId: string, parentId: string): number | undefined {
  const child = treeScope(childId);
  const parent = treeScope(parentId);
  if (!child || !parent) return undefined;
  const given = parent.deadlineAt - PARENT_CONCLUSION_MS;
  if (child.deadlineAt > given - DEADLINE_ROUNDING_MS) return undefined;
  return child.deadlineAt - (child.deadlineAt - child.launchedAt) / 10;
}

export function secondsLeft(
  timeoutSeconds: number,
  deadlineAt: number | undefined,
  now: number = Date.now(),
): number {
  if (deadlineAt === undefined) return timeoutSeconds;
  return Math.min(timeoutSeconds, Math.max(0, Math.floor((deadlineAt - now) / 1000)));
}

/**
 * The ids of `runId`'s descendants, as a subquery. Tree edges only: a run launched through the MCP
 * server records its origin too, without joining its tree.
 */
export function descendantIds(orgId: string, runId: string): SQL {
  return sql`(
    WITH RECURSIVE tree AS (
      SELECT id FROM ${runs}
      WHERE org_id = ${orgId} AND origin_run_id = ${runId} AND root_run_id IS NOT NULL
      UNION
      SELECT child.id FROM ${runs} child JOIN tree ON child.origin_run_id = tree.id
      WHERE child.org_id = ${orgId} AND child.root_run_id IS NOT NULL
    ) SELECT id FROM tree
  )`;
}

interface OrphanedRun {
  id: string;
  parentRunId: string;
  parentStatus: RunStatus;
}

/**
 * On every terminal status: a loop waits for its children before it succeeds, but a launch racing
 * its end leaves one. Each child's own end cancels its children in turn. Never rejects.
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
    await cancelOrphanedTreeRuns(
      children.map(({ id }) => ({ id, parentRunId: run.id, parentStatus: status })),
    );
  } catch (err) {
    logger.error("run tree: listing a run's living children failed", {
      runId: run.id,
      error: getErrorMessage(err),
    });
  }
}

export async function listOrphanedTreeRuns(
  executor: Pick<typeof db, "select">,
  limit: number,
): Promise<OrphanedRun[]> {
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

/** The deadline of one that could not be cancelled still ends it. */
export async function cancelOrphanedTreeRuns(orphans: readonly OrphanedRun[]): Promise<void> {
  await Promise.all(
    orphans.map(({ id, parentRunId, parentStatus }) =>
      cancelRun(id, `Cancelled: its parent run ${parentRunId} ended (${parentStatus})`).catch(
        (err) => {
          logger.warn("run tree: a child run could not be cancelled", {
            runId: id,
            parentRunId,
            error: getErrorMessage(err),
          });
        },
      ),
    ),
  );
}
