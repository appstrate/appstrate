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
 * What the navigation handed to a new conversation (`chatHandoffState`), and the key that
 * conversation is known by. The agent is handed once: the page takes it out of the history entry, so
 * neither a reload nor « back » puts it in the message box again, and lets go of it when it leaves
 * the conversation. Rewriting the entry changes its `location.key`, and the key it had is kept in
 * its state: a new one would start another conversation.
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
