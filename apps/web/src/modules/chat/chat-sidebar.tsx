// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's conversation list inside the shell's shared sidebar frame. Only
 * this list is lazy-loaded with the chat UI, so loading never blanks the shell.
 */

import { useCallback } from "react";
import { useMatch, useNavigate } from "react-router-dom";
import {
  ChatConversationList,
  ChatTransportProvider,
  SelectConversationProvider,
} from "@appstrate/module-chat/ui";
import { ChatSidebarSkeleton } from "../../components/loading-skeletons";
import { renderSpaces } from "./render-spaces";
import { contextTabState, type ConversationSidebarTab } from "./conversation-sidebar-state";
import { useConversationContextViews } from "./use-conversation-tabs";
import { useChatCan, useChatFilter, useChatTransport, useChatTranslate } from "./use-chat-runtime";

export function ChatSidebar() {
  // Layout sits above the chat's routes, so match here instead of `useParams`.
  const conversationId = useMatch("/chat/:conversationId")?.params.conversationId ?? null;
  const navigate = useNavigate();
  const transport = useChatTransport();
  const t = useChatTranslate();
  const can = useChatCan();
  const { known } = useChatFilter();
  // A conversation opens in place, whatever the list's filter; `replace` keeps conversation
  // switches out of the back-history.
  const select = useCallback(
    (id: string | null) => navigate(id ? `/chat/${id}` : "/chat", { replace: true }),
    [navigate],
  );
  // A row's « … » opens its conversation with the context panel on a tab: the panel belongs to the
  // page below this list, so the tab rides the navigation.
  const openContext = useCallback(
    (id: string, tab: ConversationSidebarTab) =>
      navigate(`/chat/${id}`, { replace: true, state: contextTabState(tab) }),
    [navigate],
  );
  const contextViews = useConversationContextViews(openContext);

  // The list waits for the mode like the page: its shape holds meanwhile.
  if (!known) return <ChatSidebarSkeleton />;
  return (
    <ChatTransportProvider value={transport ?? null}>
      <SelectConversationProvider value={select}>
        <ChatConversationList
          activeId={conversationId}
          t={t}
          can={can}
          renderSpaces={renderSpaces}
          contextViews={contextViews}
        />
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}
