// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import type { UseConversationFiles } from "@appstrate/module-chat/ui";
import { $api } from "../../api/client";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { useFiles, type FileDto } from "../../hooks/use-files";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import { useRunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useListScope } from "../../hooks/use-org-scope";
import { sumConversationAgents } from "../../lib/conversation-agents";

/**
 * What a panel read shows: its answer once it has one, kept through a refetch that fails; its
 * error only while it holds nothing; else its wait (on its way, or held while the panel is closed).
 */
export function readShown(query: { data: unknown; error: unknown }): "ready" | "error" | "pending" {
  if (query.data !== undefined) return "ready";
  return query.error ? "error" : "pending";
}

/**
 * The agents (runs) a conversation launched itself, in every space the reader reads runs in, newest
 * first, and what they and the ones below them come to (`sum`). One page: `sum.whole` says whether
 * it holds them all.
 */
export function useConversationRuns(conversationId: string | null, active: boolean) {
  const admitting = useAdmittingSpaces("runs", "chat");
  const canRead = admitting.length > 0;
  // Spanning: the conversation's runs are every space's, kept live by the organization stream.
  const scope = useListScope(true, canRead);
  const filters = { chat_session_id: conversationId ?? undefined, limit: 100 };
  // A conversation belongs to the organization: the runs it launched, in every space.
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    { params: { path: { orgId: scope.orgId ?? "" }, query: filters } },
    { enabled: scope.enabled && canRead && active && !!conversationId },
  );
  // The list schema types a row as optional-keyed (`?fields=`); this read sends no `fields`.
  const runs = (query.data?.data ?? []) as EnrichedRun[];
  return {
    query,
    runs,
    /** The runs the conversation launched itself, past this page too. */
    total: query.data?.total ?? 0,
    sum: sumConversationAgents(runs, { hasMore: query.data?.hasMore ?? false }),
    // The list spans the spaces the reader reads runs in: each row names its own once there are several.
    spanning: admitting.length > 1,
  };
}

/** What names and draws the agents of a conversation's runs, every space's: read while `shown`. */
export function useConversationAgentNames(shown: boolean) {
  return {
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
    hasMore: query.data?.hasMore ?? false,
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
