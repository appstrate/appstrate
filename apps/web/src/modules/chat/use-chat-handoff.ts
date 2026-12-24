// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  chatHandoffState,
  readChatHandoff,
  type ChatHandoff,
  type ChatHandoffAgent,
} from "../../lib/creation-handoff";

/**
 * What the navigation handed to a new conversation, and its key. The agent leaves the history entry,
 * so neither a reload nor « back » hands it again; the key stays there, as the rewrite changes
 * `location.key`.
 */
export function useChatHandoff(conversationId: string | undefined): ChatHandoff {
  const { key, pathname, state } = useLocation();
  const navigate = useNavigate();
  const { draft, agent, newChatKey = key } = readChatHandoff(state);
  const [taken, setTaken] = useState<{ agent: ChatHandoffAgent; newChatKey: string } | null>(null);
  const current = !conversationId && taken?.newChatKey === newChatKey;
  if (agent && !conversationId && !current) setTaken({ agent, newChatKey });
  else if (taken && !current) setTaken(null);

  const carriesAgent = agent !== undefined;
  useEffect(() => {
    if (!carriesAgent) return;
    navigate(pathname, { replace: true, state: chatHandoffState({ draft, newChatKey }) });
  }, [carriesAgent, navigate, pathname, draft, newChatKey]);

  return { draft, newChatKey, agent: current ? taken.agent : undefined };
}
