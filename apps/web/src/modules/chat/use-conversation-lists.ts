// SPDX-License-Identifier: Apache-2.0

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { UseConversationFiles } from "@appstrate/module-chat/ui";
import { $api, type components } from "../../api/client";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { useFiles, type FileDto } from "../../hooks/use-files";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import { useRunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import type { TreeRun } from "../../hooks/use-run-tree";
import { runTreeKeys } from "../../lib/query-keys";

type Run = components["schemas"]["Run"];

/**
 * What a panel read shows: its answer once it has one, kept through a refetch that fails; its
 * error only while it holds nothing; else its wait (on its way, or held while the panel is closed).
 */
export function readShown(query: { data: unknown; error: unknown }): "ready" | "error" | "pending" {
  if (query.data !== undefined) return "ready";
  return query.error ? "error" : "pending";
}

/** A read of a conversation's runs, in every space: held until the reader may read some. */
function useRunsScope(conversationId: string | null, active: boolean) {
  const admitting = useAdmittingSpaces("runs", "chat");
  const orgId = useCurrentOrgId();
  return {
    path: { orgId: orgId ?? "" },
    enabled: !!orgId && !!conversationId && active && admitting.length > 0,
  };
}

/** The agents a conversation launched itself, newest first: one page, of `total`. */
export function useConversationRuns(conversationId: string | null, active: boolean) {
  const { path, enabled } = useRunsScope(conversationId, active);
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    { params: { path, query: { chat_session_id: conversationId ?? undefined, limit: 100 } } },
    { enabled },
  );
  // The list schema types a row as optional-keyed (`?fields=`); this read sends no `fields`.
  const runs = (query.data?.data ?? []) as EnrichedRun[];
  return { query, runs, total: query.data?.total ?? 0 };
}

/** What every agent of a conversation adds up to, the ones below those it launched included. */
export function useConversationRunsSummary(conversationId: string | null, active: boolean) {
  const { path, enabled } = useRunsScope(conversationId, active);
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/summary",
    { params: { path, query: { context_chat_session_id: conversationId ?? undefined } } },
    { enabled },
  );
}

/** The row a list or a tree already holds of a run. */
function heldRun(qc: QueryClient, runId: string): TreeRun | undefined {
  const lists = qc.getQueriesData<{ data?: TreeRun[] }>({
    queryKey: ["get", "/api/orgs/{orgId}/runs"],
  });
  const trees = qc.getQueriesData<TreeRun[]>({ queryKey: runTreeKeys.all });
  const rows = [...lists.map(([, list]) => list?.data), ...trees.map(([, tree]) => tree)];
  return rows.flatMap((held) => held ?? []).find((run) => run.id === runId);
}

/** One agent, of any level and space: the row a list holds of it until its own read answers. */
export function useConversationAgent(runId: string, active: boolean) {
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/{id}",
    { params: { path: { orgId: orgId ?? "", id: runId } } },
    {
      enabled: !!orgId && active,
      placeholderData: () => heldRun(qc, runId) as Run | undefined,
    },
  );
  const run = query.data as EnrichedRun | undefined;
  return {
    query,
    run: run as TreeRun | undefined,
    /** With its result and its error, once read. */
    whole: query.isPlaceholderData ? undefined : run,
  };
}

/** What names, places and draws the agents of a conversation, every space's: read while `shown`. */
export function useConversationAgentNames(shown: boolean) {
  return {
    /** Each line names its space once the reader reads runs in several. */
    spanning: useAdmittingSpaces("runs", "chat").length > 1,
    agentName: useRunAgentName({ spanning: true, enabled: shown }),
    identityOf: useRunAgentIdentity(true, shown),
  };
}

/** One array, so a list not yet read keeps its identity across renders. */
const NO_FILES: FileDto[] = [];

/** The files of a conversation, in every space the reader reads files in, newest first. */
export function useConversationFiles(conversationId: string | null, active: boolean) {
  const admitting = useAdmittingSpaces("files", "chat");
  const canRead = admitting.length > 0;
  const query = useFiles({
    spanning: true,
    contextChatSessionId: conversationId ?? undefined,
    limit: 100,
    enabled: canRead && active && !!conversationId,
  });
  return {
    query,
    canRead,
    files: query.data?.data ?? NO_FILES,
    // Each row names its space once there are several.
    named: admitting.length > 1,
  };
}

/** {@link useConversationFiles} as the chat's replies read it: the panel's list, under its key. */
export const useReplyFiles: UseConversationFiles = (conversationId, active) => {
  const { canRead, files } = useConversationFiles(conversationId, active);
  return canRead ? files : null;
};

/**
 * The integrations a conversation reached, from the call journal: its own calls and its runs'.
 * A run in any space adds to it: the organization stream's terminal `run_update` and
 * `chat_session_update` frames invalidate it (`use-global-run-sync`).
 */
export function useConversationIntegrations(conversationId: string | null, active: boolean) {
  const orgId = useCurrentOrgId();
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
    { params: { path: { orgId: orgId ?? "", id: conversationId ?? "" } } },
    { enabled: !!orgId && !!conversationId && active },
  );
  return { query, integrations: query.data?.data ?? [] };
}
