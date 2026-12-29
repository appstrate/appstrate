// SPDX-License-Identifier: Apache-2.0

import { queryOptions, useQuery } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { runConversationKeys } from "../lib/query-keys";
import { conversationKey } from "../lib/run-conversation";
import { readOrgRuns } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** What the thread and its box know of a run until it is read: never what was asked nor answered. */
const MESSAGE_FIELDS = [
  "id",
  "root_run_id",
  "previous_response_id",
  "previous_run",
  "conversation_id",
  "message_session_id",
  "origin_chat_session_id",
  "userId",
  "packageId",
  "spaceId",
  "agent_name",
  "api_key_name",
  "package_ephemeral",
  "version_ref",
  "runNumber",
  "status",
  "error",
  "answered",
  "message_field",
  "of_assistant",
  "client_tools",
  "started_at",
  "duration",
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

/** The runs of the exchange a run is in, as its Journal draws them. */
export interface Exchange {
  /** Those of the whole exchange the reader may read, newest first; the run alone while they are not. */
  runs: readonly MessageRun[];
  /** Those the run continues are still to come. */
  loading: boolean;
  /** Why they could not be read. */
  failure: { error: unknown; retry: () => void } | null;
  /** They were read: what the run continues and what continues it are known. */
  known: boolean;
  /** Until then, others follow the run, or may: it is not taken for the last one. */
  followed: boolean;
}

/**
 * The exchange of `run`, read when it continues a run or another may continue it. A chat message's is
 * read in the chat: it stands alone here.
 */
export function useExchange(run: EnrichedRun): Exchange {
  const orgId = useCurrentOrgId();
  const alone = run.message_session_id !== null;
  const continues = run.conversation_id !== null;
  const mayGoOn = isTerminalRunStatus(run.status) && run.runOrigin !== "remote";
  const read = useQuery({
    ...runConversationQuery(orgId, conversationKey(run)),
    enabled: !!orgId && !alone && (continues || mayGoOn),
  });
  const { error, refetch } = read;
  const data = alone ? undefined : read.data;
  // Just launched, it may not be among them yet.
  const listed = !!data?.some(({ id }) => id === run.id);
  const runs = listed
    ? data!.map((row) => (row.id === run.id ? run : row))
    : [run, ...(data ?? [])];
  return {
    runs,
    loading: continues && !alone && !data && !error,
    failure: !data && error ? { error, retry: () => void refetch() } : null,
    known: !!data,
    followed: !data && (!!error || (run.conversation?.total ?? 1) > 1),
  };
}
