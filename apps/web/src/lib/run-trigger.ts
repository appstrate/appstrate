// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/** The fields of a run its trigger is told from. */
export const TRIGGER_FIELDS = [
  "message_session_id",
  "origin_run_id",
  "origin_run",
  "root_run_id",
  "scheduleId",
  "schedule_name",
  "runner_kind",
  "runner_name",
  "apiKeyId",
  "api_key_name",
  "endUserId",
  "end_user_name",
  "user_name",
] as const satisfies readonly (keyof EnrichedRun)[];

export type TriggeredRun = Pick<EnrichedRun, (typeof TRIGGER_FIELDS)[number]>;

export type RunTriggerType =
  "message" | "parent" | "cli" | "schedule" | "api" | "endUser" | "manual";

/**
 * What launched a run, from what the run row records; a run recording nothing is manual. A child
 * also records its parent's actor and API key, and keeps its root once its parent is deleted.
 */
export function getRunTriggerType(run: TriggeredRun): RunTriggerType {
  if (run.message_session_id) return "message";
  if (run.origin_run_id || run.root_run_id) return "parent";
  if (run.scheduleId) return "schedule";
  if (run.runner_kind === "cli") return "cli";
  if (run.apiKeyId || run.api_key_name) return "api";
  if (run.endUserId || run.end_user_name) return "endUser";
  return "manual";
}

export function getRunTriggerActor(run: TriggeredRun): string | null {
  if (run.end_user_name) return run.end_user_name;
  if (run.user_name) return run.user_name;
  if (run.api_key_name) return run.api_key_name;
  return null;
}
