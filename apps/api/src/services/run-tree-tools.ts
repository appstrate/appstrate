// SPDX-License-Identifier: Apache-2.0

/**
 * What the `start_run` and `cancel_run` tools of `@appstrate/platform` do (`run-tools-mcp.ts`).
 *
 * `start_run` speaks the vocabulary of the Appstrate MCP server's own `start_run`: its arguments
 * are checked and shaped by `launchStartRun` (`@appstrate/core/start-run-client`), whose launch
 * request is answered here by {@link launchChildRun} rather than over HTTP, and its result is
 * `projectStartRunPayload`'s.
 */

import { and, asc, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { files, runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  launchStartRun,
  projectStartRunPayload,
  truncateStartRunPayload,
  type StartRunFile,
} from "@appstrate/core/start-run-client";
import { AGENT_OUTPUT_FILE_PURPOSE, fileUri } from "@appstrate/core/file-uri";
import { isPlainObject } from "@appstrate/core/safe-json";
import { PLATFORM_INTEGRATION_ID, type ConnectionOverrides } from "@appstrate/core/integration";
import { ApiError, conflict } from "../lib/errors.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { getRun } from "./state/runs.ts";
import { readLastAssistantText } from "./state/transcript.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { holdsTool, hostedRunTreeScope } from "./run-tree.ts";
import { cancelRun } from "./run-cancel.ts";
import { recordAudit } from "./audit.ts";
import {
  launchChildRun,
  type ChildRunRequest,
  type ChildWorkspace,
  type RunTreeCaller,
} from "./run-tree-launch.ts";

/** The origin `launchStartRun` addresses; its requests never leave this process. */
const CHILD_LAUNCH_ORIGIN = "http://run-tree.invalid";

/** A tool's outcome: its JSON payload, and whether the model reads it as an error. */
export interface RunTreeToolOutcome {
  payload: Record<string, unknown>;
  isError: boolean;
}

function problem(err: ApiError): Response {
  return Response.json(
    { code: err.code, title: err.title, status: err.status, detail: err.message },
    { status: err.status, headers: { "content-type": "application/problem+json" } },
  );
}

/** The child run a `launchStartRun` request names. */
function childRequest(url: URL, body: Record<string, unknown>): ChildRunRequest {
  const connectionOverrides = isPlainObject(body.connection_overrides)
    ? (body.connection_overrides as ConnectionOverrides)
    : undefined;
  const input = isPlainObject(body.input) ? body.input : undefined;
  if (url.pathname === "/api/runs/inline") {
    return {
      kind: "inline",
      manifest: body.manifest,
      prompt: typeof body.prompt === "string" ? body.prompt : "",
      ...(input ? { input } : {}),
      ...(body.context_files !== undefined ? { contextFiles: body.context_files } : {}),
      ...(connectionOverrides ? { connectionOverrides } : {}),
    };
  }
  const match = /^\/api\/agents\/(.+)\/run$/.exec(url.pathname);
  const version = url.searchParams.get("version");
  return {
    kind: "agent",
    // The path `encodePackageIdPath` built: each segment percent-encoded, `@` and `/` literal.
    packageId: decodeURIComponent(match?.[1] ?? ""),
    ...(version ? { version } : {}),
    ...(input ? { input } : {}),
    ...(connectionOverrides ? { connectionOverrides } : {}),
  };
}

/** `launchStartRun`'s transport: its launch request answered by {@link launchChildRun}. */
function childLaunchFetch(
  caller: RunTreeCaller,
  workspace: ChildWorkspace | undefined,
): typeof fetch {
  return (async (target: string | URL | Request, init?: RequestInit) => {
    const url = new URL(target instanceof Request ? target.url : target.toString());
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : {};
    try {
      const { runId, packageId } = await launchChildRun(caller, {
        ...childRequest(url, isPlainObject(body) ? body : {}),
        workspace,
      });
      return Response.json({ id: runId, packageId, status: "pending" }, { status: 201 });
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) return problem(err);
      throw err;
    }
  }) as typeof fetch;
}

/**
 * What a child run delivers to its parent: the payload of its `output` call, or else the text of
 * its last assistant message.
 */
export async function childRunResult(
  orgId: string,
  run: { id: string; result?: unknown },
): Promise<unknown> {
  if (isPlainObject(run.result) && run.result.output !== undefined) return run.result;
  const message = await readLastAssistantText({ orgId }, run.id);
  return message === null ? undefined : { message };
}

/** How many published files a child's result lists, as the MCP server's `start_run` lists them. */
const CHILD_RUN_FILES_LIMIT = 100;

/** The files a run published, oldest first. */
async function childRunFiles(orgId: string, runId: string): Promise<StartRunFile[]> {
  const rows = await db
    .select({ id: files.id, name: files.name, mime: files.mime, size: files.size })
    .from(files)
    .where(
      and(
        eq(files.orgId, orgId),
        eq(files.runId, runId),
        eq(files.purpose, AGENT_OUTPUT_FILE_PURPOSE),
      ),
    )
    .orderBy(asc(files.createdAt))
    .limit(CHILD_RUN_FILES_LIMIT);
  return rows.map((row) => ({ ...row, uri: fileUri(row.id) }));
}

/** A child as `start_run` returns it, once its row is read. */
export interface ChildRunState {
  packageId: string | null;
  status: string;
  done: boolean;
  payload: Record<string, unknown>;
}

/**
 * What `start_run` returns for a child: its status, and once it ended its result or error and the
 * files it published. `null` once the run is gone. The one shape both the call's return and the
 * notice of an end (`run-tree-watch.ts`) carry.
 */
export async function readChildRun(
  scope: SpaceScope,
  runId: string,
): Promise<ChildRunState | null> {
  const [run] = await db
    .select({
      id: runs.id,
      packageId: runs.packageId,
      status: runs.status,
      result: runs.result,
      error: runs.error,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, scope.orgId), eq(runs.spaceId, scope.spaceId)))
    .limit(1);
  if (!run) return null;
  const done = !ACTIVE_RUN_STATUSES.has(run.status);
  if (!done) {
    return {
      packageId: run.packageId,
      status: run.status,
      done,
      payload: projectStartRunPayload(run, false),
    };
  }
  const [result, published] = await Promise.all([
    childRunResult(scope.orgId, run),
    childRunFiles(scope.orgId, runId),
  ]);
  const payload = truncateStartRunPayload(projectStartRunPayload({ ...run, result }, true));
  return {
    packageId: run.packageId,
    status: run.status,
    done,
    payload: published.length > 0 ? { ...payload, files: published } : payload,
  };
}

/**
 * Launch a child of the calling run and, unless `wait` is false, hold until it ends: the call
 * returns its result, or returns early when the calling run is stopped (`signal`) or reaches its
 * own deadline, the child then still running. The run is told of a child's end the call did not
 * return (`run-tree-watch.ts`); while the call waits, the run's slot at the run gate is given back.
 */
export async function startChildRun(
  caller: RunTreeCaller & { spaceId: string },
  args: { wait?: boolean; workspace?: ChildWorkspace } & Record<string, unknown>,
  signal: AbortSignal,
): Promise<RunTreeToolOutcome> {
  const { wait, workspace, ...launchArgs } = args;
  const hosted = hostedRunTreeScope(caller.runId);
  const watched = hosted?.children.launch();
  let returned = false;
  try {
    const launched = await launchStartRun(launchArgs, {
      origin: CHILD_LAUNCH_ORIGIN,
      headers: {},
      fetch: childLaunchFetch(caller, workspace),
      signal,
      // A child holds only its parent's tools: `log` is no default for a parent without it.
      platformLogDefault:
        hosted !== undefined && holdsTool(hosted.tools, PLATFORM_INTEGRATION_ID, "log"),
    });
    if (!launched.ok) return { payload: launched.step.payload, isError: true };
    const { runId, preliminary } = launched.launch;
    watched?.launched(runId);
    if (!hosted || wait === false) return { payload: preliminary, isError: false };

    const scope = { orgId: caller.orgId, spaceId: caller.spaceId };
    const child = await hosted.seat.whileWaiting(async () => {
      await waitForRunTerminal({
        runId,
        scope,
        timeoutMs: hosted.deadlineAt - Date.now(),
        signal,
      });
      return readChildRun(scope, runId);
    }, signal);
    if (!child) return { payload: preliminary, isError: false };
    returned = child.done;
    return { payload: child.payload, isError: child.done && child.status !== "success" };
  } finally {
    // A child this call does not return, a throw included, is told when it ends.
    watched?.settle(returned);
  }
}

/** Whether `runId` descends from `ancestorId` through runs `start_run` launched. */
async function descendsFrom(orgId: string, runId: string, ancestorId: string): Promise<boolean> {
  let current: string | null = runId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const [row] = await db
      .select({ originRunId: runs.originRunId, rootRunId: runs.rootRunId })
      .from(runs)
      .where(and(eq(runs.id, current), eq(runs.orgId, orgId)))
      .limit(1);
    // Only a tree member's parent is a tree edge: a run another launched through the MCP server
    // records its origin too, but is no part of the launcher's tree.
    if (!row?.rootRunId || !row.originRunId) return false;
    if (row.originRunId === ancestorId) return true;
    current = row.originRunId;
  }
  return false;
}

/** Cancel a living descendant of the calling run; any other run is refused. */
export async function cancelDescendantRun(
  caller: RunTreeCaller & { spaceId: string },
  runId: string,
): Promise<RunTreeToolOutcome> {
  if (!(await descendsFrom(caller.orgId, runId, caller.runId))) {
    throw new ApiError({
      status: 403,
      code: "run_tree_not_descendant",
      title: "Forbidden",
      detail: `Run '${runId}' was not launched by this run nor by one of its child runs: a run cancels only its own descendants.`,
    });
  }
  const run = await getRun({ orgId: caller.orgId, spaceId: caller.spaceId }, runId);
  if (
    !run ||
    !ACTIVE_RUN_STATUSES.has(run.status) ||
    !(await cancelRun(runId, cancelledBy(caller)))
  ) {
    throw conflict("not_cancellable", "This run cannot be cancelled: it has already ended.");
  }
  await recordAudit({
    orgId: caller.orgId,
    spaceId: caller.spaceId,
    actorType: "system",
    action: "run.cancelled",
    resourceType: "run",
    resourceId: runId,
    before: { status: run.status },
    after: { status: "cancelled", packageId: run.packageId, cancelledByRunId: caller.runId },
  });
  return { payload: { id: runId, status: "cancelled" }, isError: false };
}

function cancelledBy(caller: RunTreeCaller): string {
  return `Cancelled by its ancestor run ${caller.runId}`;
}
