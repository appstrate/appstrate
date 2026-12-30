// SPDX-License-Identifier: Apache-2.0

/**
 * Publishes the chat's place in the shell's trail: the open conversation's name, "Chat" on a new
 * one. The product is not a segment before the name: its tab in the sidebar already says it, as
 * for Studio's pages. Renaming lives in the conversation's « … » menu. Published by the chat page,
 * mounted on every format (the list is not: a phone's drawer unmounts it while closed).
 *
 * The name is the open conversation's server row (`useActiveSession`): a conversation belongs to
 * the organization, so one opened from outside the list's space filter keeps its name. The spaces
 * it touched are not part of the trail: the conversation's « … » names them.
 *
 * While sessions load a skeleton slot reserves the space; an unknown (deleted) conversation
 * publishes "Chat" alone rather than a made-up name. A conversation with an agent is named by its
 * page (`name`), which may show it before it is stored.
 */

import { useIsFetching } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ChatTransport } from "@appstrate/module-chat/ui";
import { useActiveSession, useSessions } from "@appstrate/module-chat/unread";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useBreadcrumb } from "@/stores/breadcrumb-store";
import { ShellTrailContent } from "@/components/shell-breadcrumb";
import { chatTrailEntries } from "./chat-crumb-title";

export function ChatTitleCrumb({
  conversationId,
  transport,
  name,
}: {
  conversationId: string | null;
  transport?: ChatTransport;
  /** `null` while it is not known. */
  name?: string | null;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const { isLoading } = useSessions(transport);
  const row = useActiveSession(transport, conversationId ?? "", conversationId !== null);
  // The conversation's own read, made when the list lacks its row.
  const reading =
    useIsFetching({
      queryKey: [
        "get",
        "/api/orgs/{orgId}/chat/sessions/{id}",
        { params: { path: { id: conversationId } } },
      ],
    }) > 0;
  const title = name ?? (row ? (row.title ?? t("threads.new")) : null);
  const loading =
    title === null && (name === null || (conversationId !== null && (isLoading || reading)));

  useBreadcrumb(chatTrailEntries(t("common:products.chat"), title, loading));

  if (loading) {
    return (
      <ShellTrailContent>
        <Skeleton className="h-4 w-40" />
      </ShellTrailContent>
    );
  }
  return null;
}
