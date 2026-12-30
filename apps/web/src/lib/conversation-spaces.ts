// SPDX-License-Identifier: Apache-2.0

// Must not import `@appstrate/module-chat/ui` (entry chunk).

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import {
  orgSessionsQueryKey,
  spacesOfConversation,
  type ListedConversation,
} from "@appstrate/module-chat/unread";
import { $api } from "../api/client";

/** Its own read, else its row in a loaded list. */
export function conversationSpacesOf(
  queryClient: QueryClient,
  orgId: string,
  id: string,
): readonly string[] | undefined {
  const { queryKey } = $api.queryOptions("get", "/api/orgs/{orgId}/chat/sessions/{id}", {
    params: { path: { orgId, id } },
  });
  const detail = queryClient.getQueryData<ListedConversation | null>(queryKey);
  if (detail) return spacesOfConversation(detail);
  const lists = queryClient.getQueriesData<InfiniteData<{ data: ListedConversation[] }>>({
    queryKey: orgSessionsQueryKey(orgId),
  });
  for (const [, list] of lists) {
    const row = list?.pages?.flatMap((page) => page.data).find((session) => session.id === id);
    if (row) return spacesOfConversation(row);
  }
  return undefined;
}
