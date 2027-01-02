// SPDX-License-Identifier: Apache-2.0

/**
 * What the `start_run` and `cancel_run` tools of `@appstrate/platform` do (`run-tools-mcp.ts`).
 *
 * `start_run` shares the MCP server's `start_run` vocabulary (`@appstrate/core/start-run-client`):
 * the same launch arguments, shaped by `shapeStartRun`, and the same result. Its own are
 * `workspace` and `wait`, a boolean here and a number of seconds there. A refusal is thrown as an
 * `ApiError`.
 */

import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { files, runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES, COMPLETED_RUN_STATUSES } from "@appstrate/db/run-status";
import type { RunStatus } from "@appstrate/core/run-status";
import {
  projectStartRunPayload,
  shapeStartRun,
  truncateStartRunPayload,
  withLaunchWarnings,
  type StartRunFile,
} from "@appstrate/core/start-run-client";
import { AGENT_OUTPUT_FILE_PURPOSE, fileUri } from "@appstrate/core/file-uri";
import { MAX_SOURCE_BYTES } from "@appstrate/runner-pi/large-result";
import { ApiError, conflict, invalidRequest } from "../lib/errors.ts";
import type { Actor } from "../lib/actor.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { getRun } from "./state/runs.ts";
import { readFinalMessage } from "./state/transcript.ts";
import { questionOf } from "./run-question.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { readChildProgress } from "./run-progress.ts";
import { descendantIds, hostedRunTreeScope } from "./run-tree.ts";
import {
  isReadable,
  readFileText,
  runResultUri,
  type ResourceText,
} from "./run-loop/bundle-resources.ts";
import { readStoredFileBytes } from "./files.ts";
import { cancelRun } from "./run-cancel.ts";
import { recordAudit } from "./audit.ts";
import type { ChildWorkspace, RunTreeCaller } from "./run-tree-launch.ts";

/** A tool's outcome: its JSON payload, and whether the model reads it as an error. */
export interface RunTreeToolOutcome {
  payload: Record<string, unknown>;
  isError: boolean;
}

/** What an ended child delivers to its parent: the `result` of its `start_run` payload. */
export async function childRunResult(
  orgId: string,
  run: { id: string; result?: unknown },
): Promise<unknown> {
  const finalMessage = await readFinalMessage({ orgId }, run);
  return projectStartRunPayload({ ...run, final_message: finalMessage }, true).result;
}

/** What an ended child asks, as its `start_run` payload is projected from it. */
async function childRunQuestion(orgId: string, run: { id: string; status: RunStatus }) {
  if (run.status !== "input_required") return undefined;
  return { asked: await questionOf({ orgId }, run.id) };
}

function isDescendant(orgId: string, runId: string, ancestorId: string) {
  return and(eq(runs.id, runId), inArray(runs.id, descendantIds(orgId, ancestorId)));
}

const CHILD_RUNNING_MESSAGE =
  "This child run has no result yet: a message brings it to you when it ends. Reading this again " +
  "does not make it come sooner: with nothing else to do, end your turn with one short sentence " +
  "and no tool call.";

/**
 * The JSON text of an ended child's whole result, of the `start_run` payload of one that ended on a
 * question, or, marked `done: false`, of where a living one stands; null when `runId` does not
 * descend from `parentRunId`. Throws, in the words its model reads, for a descendant with none of
 * them to give it.
 */
export async function readChildResultText(
  orgId: string,
  parentRunId: string,
  runId: string,
): Promise<string | null> {
  const [run] = await db
    .select({
      id: runs.id,
      packageId: runs.packageId,
      originRunId: runs.originRunId,
      status: runs.status,
      result: runs.result,
    })
    .from(runs)
    .where(isDescendant(orgId, runId, parentRunId))
    .limit(1);
  if (!run) return null;
  if (run.originRunId !== parentRunId) {
    throw new Error(
      `Run '${runId}' was launched by one of your child runs, which receives its result: you ` +
        "read only the results of the runs you launched.",
    );
  }
  if (ACTIVE_RUN_STATUSES.has(run.status)) {
    const progress = await readChildProgress({ orgId }, runId);
    const status = progress?.runs[0]?.status;
    // It ended during this read: its result is there.
    if (!progress || !status || !ACTIVE_RUN_STATUSES.has(status)) {
      return readChildResultText(orgId, parentRunId, runId);
    }
    const { id, ...where } = progress;
    return JSON.stringify({ id, status, done: false, message: CHILD_RUNNING_MESSAGE, ...where });
  }
  const result = await childRunResult(orgId, run);
  const question = await childRunQuestion(orgId, run);
  if (question) {
    return JSON.stringify(projectStartRunPayload({ ...run, result, question }, true), null, 2);
  }
  if (result === undefined) {
    throw new Error(`Run '${runId}' ended \`${run.status}\` and delivered no result.`);
  }
  return JSON.stringify(result, null, 2);
}

/**
 * A text file published by a run that descends from `parentRunId`, or null for any other file: an
 * unknown one, another run's, an input. Throws, in the words its model reads, for one with no text
 * to read. Descent is the whole authorisation: a parent reads what its tree delivers.
 */
export async function readChildFile(
  orgId: string,
  parentRunId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<ResourceText | null> {
  const [file] = await db
    .select({
      name: files.name,
      type: files.mime,
      size: files.size,
      storageKey: files.storageKey,
    })
    .from(files)
    .where(
      and(
        eq(files.id, fileId),
        eq(files.orgId, orgId),
        eq(files.purpose, AGENT_OUTPUT_FILE_PURPOSE),
        inArray(files.runId, descendantIds(orgId, parentRunId)),
      ),
    )
    .limit(1);
  if (!file) return null;
  if (!isReadable(file)) {
    const why =
      file.size > MAX_SOURCE_BYTES
        ? `is over ${MAX_SOURCE_BYTES / 2 ** 20} MiB, too large to read here`
        : `is not text (${file.type}) and cannot be read here`;
    throw new Error(
      `'${file.name}' ${why}. Only a run with a sandbox can open it: an inline child that holds ` +
        "your sandbox, given this URI in `context_files`, or an agent of this space that has one " +
        "and takes files, in its `message` or its `input`. With neither, go on without its " +
        "content and say so.",
    );
  }
  return readFileText(file, () => readStoredFileBytes(file, signal), signal);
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
  /** Its agent's display name, as the run list reads it. */
  name: string | null;
  status: RunStatus;
  done: boolean;
  payload: Record<string, unknown>;
}

/**
 * What `start_run` returns for a child: its status, and once it ended its result, question or error
 * and the files it published. `null` once the run is gone. The one shape both the call's return and the
 * notice of an end (`run-tree-watch.ts`) carry, each adding the launch's `warnings`, which the
 * run's row lacks.
 */
export async function readChildRun(
  scope: SpaceScope,
  runId: string,
): Promise<ChildRunState | null> {
  const [run] = await db
    .select({
      id: runs.id,
      packageId: runs.packageId,
      agentName: runs.agentName,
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
      name: run.agentName,
      status: run.status,
      done,
      payload: projectStartRunPayload(run, false),
    };
  }
  const [result, question, published] = await Promise.all([
    childRunResult(scope.orgId, run),
    childRunQuestion(scope.orgId, run),
    childRunFiles(scope.orgId, runId),
  ]);
  const payload = truncateStartRunPayload(
    projectStartRunPayload({ ...run, result, question }, true),
    `call \`read_resource\` with the uri \`${runResultUri(runId)}\` to read it`,
  );
  return {
    packageId: run.packageId,
    name: run.agentName,
    status: run.status,
    done,
    payload: published.length > 0 ? { ...payload, files: published } : payload,
  };
}

const childLaunchedMessage = (runId: string) =>
  "A message will bring you the child's result when it ends. With nothing else to do, end your " +
  "turn with one short sentence and no tool call: that is how you wait. No tool call makes it " +
  `come sooner. If you need to know where it stands, \`read_resource\` with the uri \`${runResultUri(runId)}\` says it.`;

function takeSpaceId({ space_id: spaceId, ...launchArgs }: Record<string, unknown>): {
  spaceId: string | undefined;
  launchArgs: Record<string, unknown>;
} {
  if (spaceId === undefined || typeof spaceId === "string") return { spaceId, launchArgs };
  throw invalidRequest("`space_id` must be the id of a space, as a string.", "space_id");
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
  { namedSpaces, signal }: { namedSpaces: boolean; signal: AbortSignal },
): Promise<RunTreeToolOutcome> {
  const { wait, workspace, ...rest } = args;
  const { spaceId, launchArgs } = namedSpaces
    ? takeSpaceId(rest)
    : { spaceId: undefined, launchArgs: rest };
  const elsewhere = spaceId !== undefined && spaceId !== caller.spaceId;
  const hosted = hostedRunTreeScope(caller.runId);
  const shaped = shapeStartRun(launchArgs, {
    // One in another space inherits nothing: its manifest is completed as an ordinary inline run's.
    ...(elsewhere ? { textAnswer: true } : { childRun: true }),
    callerArguments: ["workspace", "wait", ...(namedSpaces ? ["space_id"] : [])],
  });
  if (!shaped.ok) {
    const { code, error } = shaped.step.payload;
    throw new ApiError({
      status: 400,
      code: String(code),
      title: "Invalid Arguments",
      detail: String(error),
    });
  }
  const watched = hosted.children.launch();
  let returned = false;
  try {
    const child = await hosted.launchChild(
      caller,
      {
        ...shaped.request,
        ...(workspace ? { workspace } : {}),
        ...(elsewhere ? { spaceId } : {}),
      },
      signal,
    );
    const { runId, packageId, warnings } = child;
    watched.launched(child);
    const launched = withLaunchWarnings(
      projectStartRunPayload({ id: runId, packageId, status: "pending" }, false),
      { warnings },
    );
    if (wait === false) {
      return { payload: { ...launched, message: childLaunchedMessage(runId) }, isError: false };
    }

    const scope = { orgId: caller.orgId, spaceId: child.spaceId };
    const state = await hosted.seat.whileWaiting(async () => {
      await waitForRunTerminal({
        runId,
        scope,
        timeoutMs: hosted.deadlineAt - Date.now(),
        signal,
      });
      return readChildRun(scope, runId);
    }, signal);
    if (!state) return { payload: launched, isError: false };
    returned = state.done;
    return {
      payload: withLaunchWarnings(state.payload, { warnings }),
      isError: state.done && !COMPLETED_RUN_STATUSES.has(state.status),
    };
  } finally {
    // A child this call does not return, a throw included, is told when it ends.
    watched.settle(returned);
  }
}

/**
 * Cancel a living descendant of the calling run, in its actor's name; any other run is refused.
 * The return tells the caller of the end: a child it launched is not told again.
 */
export async function cancelDescendantRun(
  caller: { runId: string; orgId: string; actor: Actor | null },
  runId: string,
): Promise<{ id: string; status: "cancelled" }> {
  const { orgId, actor } = caller;
  const [descendant] = await db
    .select({ spaceId: runs.spaceId })
    .from(runs)
    .where(isDescendant(orgId, runId, caller.runId));
  if (!descendant) {
    throw new ApiError({
      status: 403,
      code: "run_tree_not_descendant",
      title: "Forbidden",
      detail: `Run '${runId}' was not launched by this run nor by one of its child runs: a run cancels only its own descendants.`,
    });
  }
  const { spaceId } = descendant;
  const run = await getRun({ orgId, spaceId }, runId);
  if (
    !run ||
    !ACTIVE_RUN_STATUSES.has(run.status) ||
    !(await hostedRunTreeScope(caller.runId).children.cancel(runId, () =>
      cancelRun(runId, `Cancelled by its ancestor run ${caller.runId}`),
    ))
  ) {
    throw conflict("not_cancellable", "This run cannot be cancelled: it has already ended.");
  }
  await recordAudit({
    orgId,
    spaceId,
    ...(actor ? { actorType: actor.type, actorId: actor.id } : { actorType: "system" }),
    action: "run.cancelled",
    resourceType: "run",
    resourceId: runId,
    before: { status: run.status },
    after: { status: "cancelled", packageId: run.packageId, cancelledByRunId: caller.runId },
  });
  return { id: runId, status: "cancelled" };
}
