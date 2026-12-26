// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's conversation list inside the shell's shared sidebar frame. Only
 * this list is lazy-loaded with the chat UI, so loading never blanks the shell.
 */

import { useCallback } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  ChatConversationList,
  ChatTransportProvider,
  SelectConversationProvider,
} from "@appstrate/module-chat/ui";
import { chatConversationOf } from "../../lib/addresses";
import { useAssistantAccess } from "../../hooks/use-assistant";
import { useAddress, useChatPath, useStudioPath } from "../../hooks/use-scope";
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
  const assistantPath = useStudioPath()("assistant");
  const onAssistant = useLocation().pathname === assistantPath;
  const access = useAssistantAccess();
  // A conversation opens in this scope; `replace` keeps conversation switches out of the
  // back-history, never the assistant's page.
  const select = useCallback(
    (id: string | null) => navigate(chatPath(id ?? undefined), { replace: !onAssistant }),
    [navigate, chatPath, onAssistant],
  );
  // A row's « … » opens its conversation with the context panel on a tab: the panel belongs to the
  // page below this list, so the tab rides the navigation.
  const openContext = useCallback(
    (id: string, tab: ConversationSidebarTab) =>
      navigate(chatPath(id), { replace: !onAssistant, state: contextTabState(tab) }),
    [navigate, chatPath, onAssistant],
  );
  const contextViews = useConversationContextViews(openContext);

  return (
    <ChatTransportProvider value={transport ?? null}>
      <SelectConversationProvider value={select}>
        <ChatConversationList
          activeId={conversationId}
          t={t}
          can={can}
          renderSpaces={renderSpaces}
          contextViews={contextViews}
          assistant={
            access === "granted"
              ? {
                  link: <Link to={assistantPath} aria-current={onAssistant ? "page" : undefined} />,
                  active: onAssistant,
                }
              : access === "preview"
                ? { withheld: t("assistant.previewed") }
                : undefined
          }
        />
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}
