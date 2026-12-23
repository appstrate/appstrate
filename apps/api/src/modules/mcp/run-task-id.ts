// SPDX-License-Identifier: Apache-2.0

/**
 * The id of the MCP task a run is: its space, then the run. A run is read inside a space and
 * `tasks/*` carries nothing else, so the id names the one to enter. Both halves are ASCII without
 * a space, under 128 characters together, as the `Mcp-Name` header takes them.
 */

import { SPACE_ID_RE } from "@appstrate/db/ids";
import { asRecord } from "@appstrate/core/safe-json";

const RUN_ID_RE = /^run_[A-Za-z0-9-]{1,64}$/;

interface RunTaskId {
  spaceId: string;
  runId: string;
}

export const runTaskId = ({ spaceId, runId }: RunTaskId): string => `${spaceId}.${runId}`;

export function parseRunTaskId(taskId: unknown): RunTaskId | undefined {
  if (typeof taskId !== "string") return undefined;
  const [spaceId = "", runId = "", ...rest] = taskId.split(".");
  return rest.length === 0 && SPACE_ID_RE.test(spaceId) && RUN_ID_RE.test(runId)
    ? { spaceId, runId }
    : undefined;
}

/** The task id a `tasks/*` message names; `undefined` for any other method. */
export function taskIdOf(message: unknown): { taskId: unknown } | undefined {
  const { method, params } = asRecord(message);
  return typeof method === "string" && method.startsWith("tasks/")
    ? { taskId: asRecord(params).taskId }
    : undefined;
}
