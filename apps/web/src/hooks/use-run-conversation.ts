// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { totalRunCost, totalSpend, type Spend } from "../components/run-cost";
import { branchTo } from "../lib/conversation-thread";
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
  "unread",
  "message_field",
  "of_assistant",
  "client_tools",
  "started_at",
  "duration",
  "cost",
  "cost_pricing_status",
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

/** `runs`, the one that is read by itself as that read holds it, which follows it live. */
const withRead = (runs: readonly MessageRun[], run: EnrichedRun) =>
  runs.map((row) => (row.id === run.id ? run : row));

/** The runs of the exchange a run is in, as its Journal draws them. */
export interface Exchange {
  /** Those of the whole exchange the reader may read, newest first; the run alone while they are not. */
  runs: readonly MessageRun[];
  /** Where the thread opens waits for them: never again once it has opened. */
  loading: boolean;
  /** Why they could not be read. */
  failure: { error: unknown; retry: () => void } | null;
  /** They were read: what the run continues and what continues it are known. */
  known: boolean;
}

/**
 * The exchange of `run`, read when it continues a run or another may continue it. A chat message's is
 * read in the chat: it stands alone here.
 */
export function useExchange(run: EnrichedRun): Exchange {
  const orgId = useCurrentOrgId();
  const alone = run.message_session_id !== null;
  const mayGoOn = isTerminalRunStatus(run.status) && run.runOrigin !== "remote";
  const hasOthers = !alone && (run.conversation_id !== null || mayGoOn);
  const read = useQuery({
    ...runConversationQuery(orgId, conversationKey(run)),
    enabled: !!orgId && hasOthers,
  });
  const { error, refetch } = read;
  const data = alone ? undefined : read.data;
  const waits = hasOthers && !data && !error;
  const [opened, setOpened] = useState(!waits);
  if (!waits && !opened) setOpened(true);
  // Just launched, it may not be among them yet.
  const listed = !!data?.some(({ id }) => id === run.id);
  const runs = listed ? withRead(data!, run) : [run, ...(data ?? [])];
  return {
    runs,
    loading: waits && !opened,
    failure: !data && error ? { error, retry: () => void refetch() } : null,
    known: !!data,
  };
}

/**
 * What the thread that ends on the run `lastId` cost, `run` being one of its exchange: each of its
 * runs with those below it. `null` while it holds one alone, or is not read: this asks for nothing.
 */
export function useThreadSpend(run: EnrichedRun, lastId: string): Spend | null {
  const { data = [] } = useQuery({
    ...runConversationQuery(useCurrentOrgId(), conversationKey(run)),
    enabled: false,
  });
  const turns = branchTo(withRead(data, run), lastId);
  return turns.length > 1 ? totalSpend(turns.map(({ message }) => totalRunCost(message))) : null;
}
