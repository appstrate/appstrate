// SPDX-License-Identifier: Apache-2.0

/**
 * Publishes the chat's place in the shell's trail: the open conversation's name, "Chat" on a new
 * one. The product is not a segment before the name: its tab in the sidebar already says it, as
 * for Studio's pages. Renaming lives in the conversation's « … » menu. Published by the chat page,
 * mounted on every format (the list is not: a phone's drawer unmounts it while closed).
 *
 * The name is the open conversation's server row (`useActiveSessionRead`): a conversation belongs to
 * the organization, so one opened from outside the list's space filter keeps its name. The spaces
 * it touched are not part of the trail: the conversation's « … » names them.
 *
 * While sessions load a skeleton slot reserves the space; an unknown (deleted) conversation
 * publishes "Chat" alone rather than a made-up name.
 */

import { useIsFetching } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ChatTransport } from "@appstrate/module-chat/ui";
import { useActiveSessionRead, useSessions } from "@appstrate/module-chat/unread";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useBreadcrumb } from "@/stores/breadcrumb-store";
import { ShellTrailContent } from "@/components/shell-breadcrumb";
import { chatTrailEntries } from "./chat-crumb-title";
import { useAgentConversationName } from "./use-agent-conversation-name";

export function ChatTitleCrumb({
  conversationId,
  transport,
}: {
  conversationId: string | null;
  transport?: ChatTransport;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const { isLoading } = useSessions(transport);
  const { session: row } = useActiveSessionRead(
    transport,
    conversationId ?? "",
    conversationId !== null,
  );
  const nameOf = useAgentConversationName();
  // The conversation's own read, made when the list lacks its row.
  const reading =
    useIsFetching({
      queryKey: [
        "get",
        "/api/orgs/{orgId}/chat/sessions/{id}",
        { params: { path: { id: conversationId } } },
      ],
    }) > 0;
  const title = !row
    ? null
    : row.object === "named_conversation"
      ? nameOf(row)
      : (row.title ?? t("threads.new"));
  const loading = conversationId !== null && !row && (isLoading || reading);

  useBreadcrumb(chatTrailEntries(t("common:products.chat"), title, loading));

  if (title === null && loading) {
    return (
      <ShellTrailContent>
        <Skeleton className="h-4 w-40" />
      </ShellTrailContent>
    );
  }
  return null;
}
