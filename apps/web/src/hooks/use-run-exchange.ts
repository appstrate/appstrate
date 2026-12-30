// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { totalRunCost, totalSpend, type Spend } from "../components/run-cost";
import { branchTo, type ConversationTurn } from "../lib/conversation-thread";
import { runExchangeKeys } from "../lib/query-keys";
import { exchangeKey } from "../lib/run-exchange";
import { readOrgRuns } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** What the thread and its box know of a run until it is read: never what was asked nor answered. */
const MESSAGE_FIELDS = [
  "id",
  "root_run_id",
  "previous_response_id",
  "previous_run",
  "exchange_id",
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
  "of_assistant",
  "client_tools",
  "started_at",
  "duration",
  "cost",
  "cost_pricing_status",
  "sub_runs",
] as const satisfies readonly (keyof EnrichedRun)[];

/** The one read by itself says its message too. */
export type MessageRun = Pick<EnrichedRun, (typeof MESSAGE_FIELDS)[number]> &
  Partial<Pick<EnrichedRun, "message" | "message_withheld">>;

/** Exported for its test. */
export function runExchangeQuery(orgId: string | null, exchangeId: string) {
  return queryOptions({
    queryKey: runExchangeKeys.of(orgId, exchangeId),
    queryFn: ({ signal }) =>
      readOrgRuns<MessageRun>(orgId, { exchange_id: exchangeId }, MESSAGE_FIELDS, signal),
  });
}

/**
 * `runs`, newest first, with the one read by itself as that read holds it, which follows it live. Just
 * launched, it may not be among them yet.
 */
const withRead = (runs: readonly MessageRun[], run: EnrichedRun) =>
  runs.some(({ id }) => id === run.id)
    ? runs.map((row) => (row.id === run.id ? run : row))
    : [run, ...runs];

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
 * read in the chat: it stands alone here. `standIn`: `run` is the row of a list, which may still say
 * that it goes when others follow it already: its own read alone says that nothing does.
 */
export function useExchange(run: EnrichedRun, { standIn = false } = {}): Exchange {
  const orgId = useCurrentOrgId();
  const alone = run.message_session_id !== null;
  const mayGoOn = (standIn || isTerminalRunStatus(run.status)) && run.runOrigin !== "remote";
  const hasOthers = !alone && (run.exchange_id !== null || mayGoOn);
  const read = useQuery({
    ...runExchangeQuery(orgId, exchangeKey(run)),
    enabled: !!orgId && hasOthers,
  });
  const { error, refetch } = read;
  const data = alone ? undefined : read.data;
  const waits = hasOthers && !data && !error;
  const [opened, setOpened] = useState(!waits);
  if (!waits && !opened) setOpened(true);
  return {
    runs: withRead(data ?? [], run),
    loading: waits && !opened,
    failure: !data && error ? { error, retry: () => void refetch() } : null,
    known: !!data,
  };
}

/** What the runs of a thread cost, each with those below it; `null` when it holds one alone. */
export const spendOfTurns = (
  turns: readonly Pick<ConversationTurn<MessageRun>, "message">[],
): Spend | null =>
  turns.length > 1 ? totalSpend(turns.map(({ message }) => totalRunCost(message))) : null;

/**
 * {@link spendOfTurns} for a panel that stands apart from its thread: the one that ends on the run
 * `lastId`, `run` being one of its exchange. `null` too while it is not read: this asks for nothing.
 */
export function useThreadSpend(run: EnrichedRun, lastId: string): Spend | null {
  const { data = [] } = useQuery({
    ...runExchangeQuery(useCurrentOrgId(), exchangeKey(run)),
    enabled: false,
  });
  return spendOfTurns(branchTo(withRead(data, run), lastId));
}
