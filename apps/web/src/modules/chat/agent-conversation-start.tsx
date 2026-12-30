// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
import { Navigate } from "react-router";
import { canReadRuns, canRunAgents } from "@appstrate/core/permissions";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import { cn } from "@appstrate/ui/cn";
import { THREAD_COLUMN_CLASS } from "@appstrate/ui/transcript/turn";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { isUnreadable } from "../../api/errors";
import {
  AgentConversationSkeleton,
  AgentWelcomeSkeleton,
  ChatHeaderActionsBlocks,
} from "../../components/loading-skeletons";
import { ResourceErrorState } from "../../components/page-states";
import { ResourceReadSpace } from "../../components/resource-read-space";
import { RetryAlert } from "../../components/retry-alert";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useAgents, usePackageDetail } from "../../hooks/use-packages";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useRun } from "../../hooks/use-runs";
import { useChatPath, useCurrentSpaceId } from "../../hooks/use-scope";
import { useSpaces } from "../../hooks/use-spaces";
import { isPackageId } from "../../lib/agent-filter";
import { errorMessage } from "../../lib/mutation-error";
import { isQueryInFlight } from "../../lib/query-state";
import { mayDiscuss } from "../../lib/run-conversation";
import { ChatTitleCrumb } from "./chat-title-crumb";
import type { OpenAgentConversation } from "./use-agent-conversations";

interface Start<Conversation> {
  /** The conversation it would be, under an id the server does not know yet. */
  onStart: (conversation: Conversation) => void;
}

interface RunStart extends Start<AgentConversationRow> {
  runId: string;
  /** In place of a run its reader cannot go on with. */
  unknown: ReactNode;
}

interface AgentStart extends Start<OpenAgentConversation> {
  packageId: string;
  /** `null` when the address names none. */
  spaceId: string | null;
  /** In place of an agent its reader cannot write to there. */
  unavailable: ReactNode;
}

/** The conversation `id` of an agent in a space, as the chat would list it, but for its last run. */
const unsent = (
  id: string,
  spaceId: string,
  agent: AgentConversationRow["agent"],
): Omit<AgentConversationRow, "runId" | "runNumber"> => ({
  object: "agent_conversation",
  id,
  title: null,
  agent,
  spaceId,
  generating: false,
  unread: false,
  updatedAt: "",
});

/** A new conversation with an agent, until that agent is read in the space of the conversation. */
export function AgentConversationWith(start: AgentStart) {
  const { packageId, spaceId, unavailable } = start;
  const { data: spaces, error, refetch } = useSpaces();
  if (!spaceId || !isPackageId(packageId)) return unavailable;
  // Without them, what its reader may do there is not known.
  if (error && !spaces) return <ReadFailed error={error} onRetry={() => void refetch()} />;
  return (
    <ReadSpaceProvider spaceId={spaceId}>
      <AgentToWriteTo {...start} spaceId={spaceId} />
    </ReadSpaceProvider>
  );
}

function AgentToWriteTo({
  packageId,
  spaceId,
  onStart,
  unavailable,
}: AgentStart & { spaceId: string }) {
  const query = usePackageDetail("agent", packageId);
  const { data: agent, error } = query;
  const { can, ready } = usePermissions();
  const may = useWritesInChat() && canRunAgents(can);
  const [id] = useState(mintSessionId);
  // An answer kept from another page does not say what the agent takes now.
  const read = ready && (query.isFetchedAfterMount || (!query.isPending && !query.isFetching));
  const offered = may && !isUnreadable(error) && !!agent?.message_space_ids?.includes(spaceId);
  const starts = read && offered;
  useEffect(() => {
    if (!starts || !agent) return;
    const { display_name = null, icon = null, color = null } = agent;
    onStart({
      ...unsent(id, spaceId, { packageId, display_name, icon, color }),
      runId: null,
      runNumber: null,
    });
  }, [starts, agent, packageId, spaceId, id, onStart]);
  if (ready && !may) return unavailable;
  if (!read || starts) return <AgentStartSkeleton spaceId={spaceId} />;
  if (error && !isUnreadable(error) && !agent) {
    return <ReadFailed error={error} onRetry={() => void query.refetch()} />;
  }
  return unavailable;
}

function ReadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <>
      <ChatTitleCrumb conversationId={null} />
      <div className={cn("py-4", THREAD_COLUMN_CLASS)}>
        <RetryAlert message={errorMessage(error)} onRetry={onRetry} />
      </div>
    </>
  );
}

function AgentStartSkeleton({ spaceId }: { spaceId: string }) {
  return (
    <>
      <ChatTitleCrumb conversationId={null} name={null} />
      <AgentWelcomeSkeleton spaceId={spaceId} />
    </>
  );
}

/** A conversation about to start from a run, until that run is read in its own space. */
export function AgentConversationStart(start: RunStart) {
  return (
    <ResourceReadSpace kind="run" id={start.runId} pending={<StartSkeleton />}>
      <RunToStartFrom {...start} />
    </ResourceReadSpace>
  );
}

function RunToStartFrom({ runId, onStart, unknown }: RunStart) {
  const query = useRun(runId);
  const run = query.isPlaceholderData ? undefined : query.data;
  const agents = useAgents();
  const { can, ready: permissionsReady } = usePermissions();
  const writesInChat = useWritesInChat();
  const chat = useChatPath();
  const [id] = useState(mintSessionId);
  const starts = !!run && !run.agent_conversation_id && writesInChat && mayDiscuss(run);
  const ready = starts && !isQueryInFlight(agents);
  useEffect(() => {
    if (!ready) return;
    const agent = agents.data?.find((each) => each.id === run.packageId);
    onStart({
      ...unsent(id, run.spaceId, {
        packageId: run.packageId,
        display_name: agent?.display_name ?? run.agent_name,
        icon: agent?.icon ?? null,
        color: agent?.color ?? null,
      }),
      runId: run.id,
      runNumber: run.runNumber,
    });
  }, [ready, run, agents.data, id, onStart]);
  if (run?.agent_conversation_id) return <Navigate to={chat(run.agent_conversation_id)} replace />;
  const unreadable = isUnreadable(query.error) || (permissionsReady && !canReadRuns(can));
  if (run ? !starts : unreadable) return unknown;
  if (query.error && !run) {
    return (
      <>
        <ChatTitleCrumb conversationId={null} />
        <ResourceErrorState error={query.error} />
      </>
    );
  }
  return <StartSkeleton />;
}

function StartSkeleton() {
  return (
    <>
      <ChatTitleCrumb conversationId={null} name={null} />
      <ChatHeaderActionsBlocks conversation />
      <AgentConversationSkeleton spaceId={useCurrentSpaceId()} deleted={false} />
    </>
  );
}
