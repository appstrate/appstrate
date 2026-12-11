// SPDX-License-Identifier: Apache-2.0

/** The spaces a conversation touched, as the cache holds them. Must not import `@appstrate/module-chat/ui` (entry chunk). */

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { orgSessionsQueryKey } from "@appstrate/module-chat/unread";
import { $api } from "../../api/client";

interface TouchedRow {
  id: string;
  space_ids: string[];
}

/**
 * The spaces conversation `id` touched: its own read, else its row in a loaded list; `undefined`
 * while neither holds it.
 */
export function conversationSpacesOf(
  queryClient: QueryClient,
  orgId: string,
  id: string,
): readonly string[] | undefined {
  const { queryKey } = $api.queryOptions("get", "/api/orgs/{orgId}/chat/sessions/{id}", {
    params: { path: { orgId, id } },
  });
  const detail = queryClient.getQueryData<TouchedRow | null>(queryKey);
  if (detail) return detail.space_ids;
  const lists = queryClient.getQueriesData<InfiniteData<{ data: TouchedRow[] }>>({
    queryKey: orgSessionsQueryKey(orgId),
  });
  for (const [, list] of lists) {
    const row = list?.pages?.flatMap((page) => page.data).find((session) => session.id === id);
    if (row) return row.space_ids;
  }
  return undefined;
}
