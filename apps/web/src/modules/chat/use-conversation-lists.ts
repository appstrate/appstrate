// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { activeRunStatusValues, runStatusValues, type RunStatus } from "@appstrate/core/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import type { UseConversationFiles } from "@appstrate/module-chat/ui";
import { $api, client, type components } from "../../api/client";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { useFilesPaged, type FileDto, type FileListFilters } from "../../hooks/use-files";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import { useRunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import type { TreeRun } from "../../hooks/use-run-tree";
import { runTreeKeys } from "../../lib/query-keys";
import { toggleValue } from "../../lib/toggle-value";

type Run = components["schemas"]["Run"];

/**
 * What a panel read shows: its answer once it has one, kept through a refetch that fails; its
 * error only while it holds nothing; else its wait.
 */
export function readShown(query: { data: unknown; error: unknown }): "ready" | "error" | "pending" {
  if (query.data !== undefined) return "ready";
  return query.error ? "error" : "pending";
}

/** A read of a conversation's runs, in every space: held until the reader may read some. */
function useRunsScope(conversationId: string | null) {
  const admitting = useAdmittingSpaces("runs", "chat");
  const orgId = useCurrentOrgId();
  return {
    path: { orgId: orgId ?? "" },
    enabled: !!orgId && !!conversationId && admitting.length > 0,
  };
}

export type AgentsFilter = "all" | "going" | "failed";

/** What a reader asks of a conversation's agents. */
export interface AgentsAsked {
  search: string;
  filter: AgentsFilter;
}

const FILTER_STATUS: Record<AgentsFilter, RunStatus[] | undefined> = {
  all: undefined,
  going: [...activeRunStatusValues],
  failed: runStatusValues.filter(isFailedRunStatus),
};

const RUNS_PAGE_SIZE = 50;

/**
 * A conversation's agents, newest first, page after page of `total`: those it launched itself, or,
 * searched or filtered, those of every level that match. The rows of the previous search stay until
 * the next one answers, so `launches` says which of the two the rows at hand are.
 */
export function useConversationRuns(
  conversationId: string | null,
  { search, filter }: AgentsAsked,
) {
  const { path, enabled } = useRunsScope(conversationId);
  const launches = search === "" && filter === "all";
  const conversation = conversationId ?? undefined;
  const query = launches
    ? { chat_session_id: conversation, limit: RUNS_PAGE_SIZE }
    : {
        context_chat_session_id: conversation,
        q: search || undefined,
        status: FILTER_STATUS[filter],
        limit: RUNS_PAGE_SIZE,
      };
  const kept = JSON.stringify([conversationId, filter]);
  const read = useInfiniteQuery({
    queryKey: pagedQueryKey("/api/orgs/{orgId}/runs", { params: { path, query } }),
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await client.GET("/api/orgs/{orgId}/runs", {
        params: { path, query: { ...query, startingAfter: pageParam } },
        signal,
      });
      // The list schema types a row as optional-keyed (`?fields=`); this read sends no `fields`.
      return { ...data!, data: data!.data as EnrichedRun[], launches };
    },
    ...keysetPaging,
    enabled,
    meta: { kept },
    placeholderData: (previous, previousQuery) =>
      previousQuery?.meta?.kept === kept ? previous : undefined,
  });
  const pages = read.data?.pages ?? [];
  return {
    query: read,
    runs: pages.flatMap((page) => page.data),
    total: pages[0]?.total ?? 0,
    launches: pages[0]?.launches ?? launches,
  };
}

/** The agents a conversation launched itself that go, the latest first; none until they are read. */
export function useConversationGoingLaunches(conversationId: string): EnrichedRun[] {
  const { path, enabled } = useRunsScope(conversationId);
  const query = {
    chat_session_id: conversationId,
    status: [...activeRunStatusValues],
    limit: RUNS_PAGE_SIZE,
  };
  const { data } = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    { params: { path, query } },
    { enabled },
  );
  // As above: this read sends no `fields`, so its rows are whole.
  return (data?.data ?? []) as EnrichedRun[];
}

/**
 * What every agent of a conversation adds up to; with a `level`, the ones it launched itself
 * (`root`) or the ones below those (`sub`).
 */
export function useConversationRunsSummary(conversationId: string | null, level?: "root" | "sub") {
  const { path, enabled } = useRunsScope(conversationId);
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/summary",
    { params: { path, query: { context_chat_session_id: conversationId ?? undefined, level } } },
    { enabled },
  );
}

const REPLY_RUN_FIELDS = [
  "id",
  "packageId",
  "spaceId",
  "status",
  "started_at",
  "duration",
] as const;

/** The run that wrote a reply: what dates, times and links the reply. */
export type ReplyRun = Pick<EnrichedRun, (typeof REPLY_RUN_FIELDS)[number]>;

/** As many as one read names, and one page holds. */
const RUNS_NAMED = 100;

const NO_REPLY_RUNS: ReadonlyMap<string, ReplyRun> = new Map();
const byRunId = (runs: readonly ReplyRun[]): ReadonlyMap<string, ReplyRun> =>
  new Map(runs.map((run) => [run.id, run]));

/** The runs `runIds` that wrote the replies of a conversation, by id: those read so far. */
export function useReplyRuns(
  conversationId: string | null,
  runIds: readonly string[],
): ReadonlyMap<string, ReplyRun> {
  const { path, enabled } = useRunsScope(conversationId);
  const query = { include_messages: true, limit: RUNS_NAMED, fields: REPLY_RUN_FIELDS.join(",") };
  const { queryKey } = $api.queryOptions("get", "/api/orgs/{orgId}/runs", {
    params: { path, query: { ...query, id: [...runIds] } },
  });
  const { data } = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const parts = Array.from({ length: Math.ceil(runIds.length / RUNS_NAMED) }, (_, part) =>
        runIds.slice(part * RUNS_NAMED, (part + 1) * RUNS_NAMED),
      );
      const reads = await Promise.all(
        parts.map((id) =>
          client.GET("/api/orgs/{orgId}/runs", {
            params: { path, query: { ...query, id } },
            signal,
          }),
        ),
      );
      // The list schema types a row as optional-keyed; every field of `ReplyRun` is asked for.
      return reads.flatMap((read) => read.data!.data as ReplyRun[]);
    },
    select: byRunId,
    enabled: enabled && runIds.length > 0,
    placeholderData: keepPreviousData,
  });
  return data ?? NO_REPLY_RUNS;
}

/** The row a list or a tree already holds of a run. */
function heldRun(qc: QueryClient, runId: string): TreeRun | undefined {
  const lists = qc.getQueriesData<InfiniteData<{ data: TreeRun[] }>>({
    queryKey: ["get", "/api/orgs/{orgId}/runs", "paged"],
  });
  const trees = qc.getQueriesData<TreeRun[]>({ queryKey: runTreeKeys.all });
  const pages = lists.flatMap(([, list]) => list?.pages ?? []);
  const rows = [...pages.map((page) => page.data), ...trees.map(([, tree]) => tree ?? [])];
  return rows.flat().find((run) => run.id === runId);
}

/** One agent, of any level and space: the row a list holds of it until its own read answers. */
export function useConversationAgent(runId: string) {
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/{id}",
    { params: { path: { orgId: orgId ?? "", id: runId } } },
    {
      enabled: !!orgId,
      placeholderData: () => heldRun(qc, runId) as Run | undefined,
    },
  );
  return {
    query,
    run: query.data as TreeRun | undefined,
  };
}

/** What names, places and draws the agents of a conversation, every space's. */
export function useConversationAgentNames() {
  return {
    /** Each line names its space once the reader reads runs in several. */
    spanning: useAdmittingSpaces("runs", "chat").length > 1,
    agentName: useRunAgentName({ spanning: true }),
    identityOf: useRunAgentIdentity(true),
  };
}

/** What the lines of one list of agents share, none unfolded at first. */
export function useConversationAgentLines() {
  const [unfolded, setUnfolded] = useState<string[]>([]);
  return {
    names: useConversationAgentNames(),
    /** Whose sub-agents show. Held by the list: a line that changes group keeps its own. */
    isUnfolded: (runId: string) => unfolded.includes(runId),
    onToggle: (runId: string) => setUnfolded((current) => toggleValue(current, runId)),
  };
}

/**
 * The files of a conversation, in every space the reader reads files in, newest first, those of
 * the pages loaded. Without a search or a purpose, one read for the replies, the tab's count and
 * its list.
 */
export function useConversationFiles(
  conversationId: string | null,
  asked: Pick<FileListFilters, "search" | "purpose" | "enabled"> = {},
) {
  const admitting = useAdmittingSpaces("files", "chat");
  const canRead = admitting.length > 0;
  const query = useFilesPaged({
    ...asked,
    spanning: true,
    contextChatSessionId: conversationId ?? undefined,
    limit: 100,
    enabled: canRead && !!conversationId && asked.enabled !== false,
  });
  const pages = query.data?.pages;
  const files = useMemo((): FileDto[] => pages?.flatMap((page) => page.data) ?? [], [pages]);
  return {
    query,
    canRead,
    files,
    /** How many there are, loaded or not; undefined until the list answers. */
    total: pages?.[pages.length - 1]?.total,
    // Each row names its space once there are several.
    named: admitting.length > 1,
  };
}

/** {@link useConversationFiles} as the chat's replies read it: the panel's list, under its key. */
export const useReplyFiles: UseConversationFiles = (conversationId, active) => {
  const { canRead, files } = useConversationFiles(conversationId, { enabled: active });
  return canRead ? files : null;
};

/**
 * The integrations a conversation reached, from the call journal: its own calls and its runs'.
 * A run in any space adds to it: the organization stream's terminal `run_update` and
 * `chat_session_update` frames invalidate it (`use-global-run-sync`).
 */
export function useConversationIntegrations(conversationId: string | null) {
  const orgId = useCurrentOrgId();
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
    { params: { path: { orgId: orgId ?? "", id: conversationId ?? "" } } },
    { enabled: !!orgId && !!conversationId },
  );
  return { query, integrations: query.data?.data ?? [] };
}
