// SPDX-License-Identifier: Apache-2.0

/**
 * The id of the MCP task a run is: the space to read it in, then the run, as the `Mcp-Name` header
 * takes it (ASCII, no space).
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

/** The methods of the Tasks extension this server answers (`TaskStore`). */
const TASK_METHODS: ReadonlySet<unknown> = new Set(["tasks/get", "tasks/update", "tasks/cancel"]);

/** The task id a message of the Tasks extension names; `undefined` for any other method. */
export function taskIdOf(message: unknown): { taskId: unknown } | undefined {
  const { method, params } = asRecord(message);
  return TASK_METHODS.has(method) ? { taskId: asRecord(params).taskId } : undefined;
}
