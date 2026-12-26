// SPDX-License-Identifier: Apache-2.0

import { queryOptions, useQuery } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runConversationKeys } from "../lib/query-keys";
import { readOrgRuns } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** What the page draws of a message until its run is read: never what was asked nor answered. */
const MESSAGE_FIELDS = [
  "id",
  "root_run_id",
  "previous_response_id",
  "previous_run",
  "conversation_id",
  "packageId",
  "spaceId",
  "agent_name",
  "api_key_name",
  "package_ephemeral",
  "runNumber",
  "status",
  "error",
  "answered",
  "message_field",
  "of_assistant",
  "started_at",
  "duration",
  "cost",
  "cost_pricing_status",
  "tool_call_count",
  "sub_runs",
] as const satisfies readonly (keyof EnrichedRun)[];

export type MessageRun = Pick<EnrichedRun, (typeof MESSAGE_FIELDS)[number]>;

/** Exported for its test. */
export function runConversationQuery(orgId: string | null, conversationId: string) {
  return queryOptions({
    queryKey: runConversationKeys.of(orgId, conversationId),
    queryFn: ({ signal }) =>
      readOrgRuns<MessageRun>(orgId, { conversation_id: conversationId }, MESSAGE_FIELDS, signal),
  });
}

/** Every message of a conversation the reader may read, newest first. */
export function useRunConversation(conversationId: string) {
  const orgId = useCurrentOrgId();
  return useQuery({ ...runConversationQuery(orgId, conversationId), enabled: !!orgId });
}
