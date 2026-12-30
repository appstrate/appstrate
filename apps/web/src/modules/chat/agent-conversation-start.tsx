// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
import { Navigate } from "react-router";
import { canReadRuns } from "@appstrate/core/permissions";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { isUnreadable } from "../../api/errors";
import {
  AgentConversationSkeleton,
  ChatHeaderActionsBlocks,
} from "../../components/loading-skeletons";
import { ResourceErrorState } from "../../components/page-states";
import { ResourceReadSpace } from "../../components/resource-read-space";
import { useAgents } from "../../hooks/use-packages";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useRun } from "../../hooks/use-runs";
import { useChatPath, useCurrentSpaceId } from "../../hooks/use-scope";
import { isQueryInFlight } from "../../lib/query-state";
import { mayDiscuss } from "../../lib/run-conversation";
import { ChatTitleCrumb } from "./chat-title-crumb";

interface Start {
  runId: string;
  /** The conversation the run would open, under an id the server does not know yet. */
  onStart: (conversation: AgentConversationRow) => void;
  /** In place of a run its reader cannot go on with. */
  unknown: ReactNode;
}

/** A conversation about to start from a run, until that run is read in its own space. */
export function AgentConversationStart(start: Start) {
  return (
    <ResourceReadSpace kind="run" id={start.runId} pending={<StartSkeleton />}>
      <RunToStartFrom {...start} />
    </ResourceReadSpace>
  );
}

function RunToStartFrom({ runId, onStart, unknown }: Start) {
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
      object: "agent_conversation",
      id,
      title: null,
      agent: {
        packageId: run.packageId,
        display_name: agent?.display_name ?? run.agent_name,
        icon: agent?.icon ?? null,
        color: agent?.color ?? null,
      },
      spaceId: run.spaceId,
      runId: run.id,
      runNumber: run.runNumber,
      generating: false,
      unread: false,
      updatedAt: "",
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
