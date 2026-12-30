// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's conversation list inside the shell's shared sidebar frame. Only
 * this list is lazy-loaded with the chat UI, so loading never blanks the shell.
 */

import { useCallback } from "react";
import { useNavigate } from "react-router";
import {
  ChatConversationList,
  ChatTransportProvider,
  SelectConversationProvider,
} from "@appstrate/module-chat/ui";
import { chatConversationOf } from "../../lib/addresses";
import { RenameModal } from "../../components/rename-modal";
import { useAddress, useChatPath } from "../../hooks/use-scope";
import { AgentConversationMenu } from "./agent-conversation-menu";
import { useAgentConversationName } from "./use-agent-conversation-name";
import { renderSpaces } from "./render-spaces";
import { contextTabState, type ConversationSidebarTab } from "./conversation-sidebar-state";
import { useConversationContextViews } from "./use-conversation-tabs";
import { useChatCan, useChatTransport, useChatTranslate } from "./use-chat-runtime";

export function ChatSidebar() {
  // Layout sits above the chat's routes, so read the address here instead of `useParams`.
  const conversationId = chatConversationOf(useAddress());
  const chatPath = useChatPath();
  const navigate = useNavigate();
  const transport = useChatTransport();
  const t = useChatTranslate();
  const can = useChatCan();
  // A conversation opens in this scope; `replace` keeps conversation switches out of the
  // back-history.
  const select = useCallback(
    (id: string | null) => navigate(chatPath(id ?? undefined), { replace: true }),
    [navigate, chatPath],
  );
  // A row's « … » opens its conversation with the context panel on a tab: the panel belongs to the
  // page below this list, so the tab rides the navigation.
  const openContext = useCallback(
    (id: string, tab: ConversationSidebarTab) =>
      navigate(chatPath(id), { replace: true, state: contextTabState(tab) }),
    [navigate, chatPath],
  );
  const contextViews = useConversationContextViews(openContext);
  const nameOf = useAgentConversationName();

  return (
    <ChatTransportProvider value={transport ?? null}>
      <SelectConversationProvider value={select}>
        <ChatConversationList
          activeId={conversationId}
          t={t}
          can={can}
          renderSpaces={renderSpaces}
          contextViews={contextViews}
          agentConversations={{ nameOf, Menu: AgentConversationMenu }}
          RenameModal={RenameModal}
        />
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}
