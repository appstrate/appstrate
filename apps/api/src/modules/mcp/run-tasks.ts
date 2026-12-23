// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP Tasks extension over runs. A task is a run: this store writes nothing and reads the
 * run's own routes in-process, so a handle answers on any replica and after a restart, and those
 * routes alone decide who reads or cancels.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type DetailedTask,
  type Task,
  type TaskStore,
} from "@appstrate/mcp-transport";
import {
  isStartRunTerminalStatus,
  projectStartRunPayload,
  withLaunchWarnings,
} from "@appstrate/core/start-run-client";
import { asString } from "./tool-results.ts";
import { asRecord } from "@appstrate/core/safe-json";
import type { RunIntegrationUnboundWire } from "@appstrate/shared-types";
import { recordedLaunchWarning } from "../../services/integration-connection-resolver.ts";
import { parseRunTaskId, runTaskId } from "./run-task-id.ts";
import {
  progressLine,
  startRunClient,
  startRunResult,
  type McpSurface,
  type McpToolContext,
} from "./tools.ts";

const MIN_POLL_MS = 4_000;
const MAX_POLL_MS = 30_000;

/**
 * Half the run's age, within bounds. A client that reads the task at once, then on this schedule,
 * asks at 0, 4, 8, 12, 18, 27 and 40.5 s: 7 reads and the launch in a run's first minute, then 2 a
 * minute. A dozen runs launched together cost 96 of the 120 requests a minute the endpoint allows
 * a caller, then 24. A result is read at most 4 s, or half the run's duration, after it exists.
 */
export function runPollIntervalMs(startedAt: string, now = Date.now()): number {
  const half = Math.round((now - Date.parse(startedAt)) / 2);
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, half));
}

type RunRecord = Record<string, unknown>;

const upstreamFailure = (act: string, status: number) =>
  new ProtocolError(ProtocolErrorCode.InternalError, `Could not ${act} the run (HTTP ${status}).`);

/** `surface` is the connection's; the space entered decides on a connection to several. */
export function buildRunTaskStore(ctx: McpToolContext, surface: McpSurface): TaskStore {
  const client = startRunClient(ctx);
  const spaceId = ctx.scope.spaceId;
  const { invokes } = ctx.orgSpaces?.current.surface ?? surface;

  /**
   * The path of the run a task id names, when it is of the space this request entered and the
   * caller may run operations there, as reading or cancelling a run by `invoke_operation` asks.
   */
  const runPath = (taskId: string): string | undefined => {
    const id = parseRunTaskId(taskId);
    return id && id.spaceId === spaceId && invokes
      ? `${ctx.origin}/api/runs/${id.runId}`
      : undefined;
  };

  const request = (url: string, method: "GET" | "POST" = "GET") =>
    client.fetch(url, { method, headers: client.headers });

  const readRun = async (path: string | undefined): Promise<RunRecord | undefined> => {
    if (!path) return undefined;
    const response = await request(path);
    if (response.status === 404 || response.status === 403) return undefined;
    if (!response.ok) throw upstreamFailure("read", response.status);
    return asRecord(await response.json());
  };

  /** Where a living run stands; a failed read leaves the task without a message. */
  const progressOf = async (path: string) => {
    const response = await request(`${path}/progress`);
    if (!response.ok) return {};
    const { runs } = asRecord(await response.json());
    const own = asRecord(Array.isArray(runs) ? runs[0] : undefined);
    const said = Array.isArray(own.log)
      ? progressLine(asString(asRecord(own.log.at(-1)).message))
      : null;
    const tool = asString(own.calling_tool);
    return {
      at: asString(own.last_activity_at),
      message: said ?? (tool ? `Calling ${tool}` : undefined),
    };
  };

  const task = (run: RunRecord, status: Task["status"], updatedAt?: string, message?: string) => {
    const createdAt = asString(run.started_at) ?? new Date().toISOString();
    return {
      taskId: runTaskId({ spaceId, runId: String(run.id) }),
      status,
      ...(message ? { statusMessage: message } : {}),
      createdAt,
      lastUpdatedAt: updatedAt ?? createdAt,
      // A run's row is kept until its agent's runs or its organization are deleted.
      ttlMs: null,
      pollIntervalMs: runPollIntervalMs(createdAt),
    };
  };

  return {
    // Only the launch says its warnings in full: the run keeps which integrations it started
    // without, and none of those about the run itself.
    create: async ({ context: run = {} }) => {
      const warnings = Array.isArray(run.warnings) ? run.warnings : [];
      const said = warnings.flatMap((warning) => asString(asRecord(warning).message) ?? []);
      return task(run, "working", undefined, said.join(" "));
    },
    get: async (taskId): Promise<DetailedTask | undefined> => {
      const path = runPath(taskId);
      const run = await readRun(path);
      if (!path || !run) return undefined;
      if (!isStartRunTerminalStatus(run.status)) {
        const { at, message } = await progressOf(path);
        return { ...task(run, "working", at, message), status: "working" };
      }
      const endedAt = asString(run.completed_at);
      if (run.status === "cancelled") {
        return { ...task(run, "cancelled", endedAt, asString(run.error)), status: "cancelled" };
      }
      const unbound = run.integrations_unbound as RunIntegrationUnboundWire[] | null;
      const warnings = unbound?.map(recordedLaunchWarning);
      const result = await startRunResult(
        ctx,
        { payload: withLaunchWarnings(projectStartRunPayload(run, true), { warnings }) },
        client,
      );
      return {
        ...task(run, "completed", endedAt),
        status: "completed",
        // A task's `failed` is a protocol error's: a run that failed says so in its result.
        result: { ...result, isError: run.status !== "success" },
      };
    },
    // A run asks its client for no input: every key is unknown, and ignored.
    update: async (taskId) => (await readRun(runPath(taskId))) !== undefined,
    cancel: async (taskId) => {
      const path = runPath(taskId);
      if (!path) return false;
      const response = await request(`${path}/cancel`, "POST");
      if (response.ok) return true;
      if (response.status === 404) return false;
      const { code, detail } = asRecord(await response.json().catch(() => null));
      if (code === "not_cancellable") return true;
      if (response.status === 403) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          asString(detail) ?? "You may not cancel this run.",
        );
      }
      throw upstreamFailure("cancel", response.status);
    },
  };
}
