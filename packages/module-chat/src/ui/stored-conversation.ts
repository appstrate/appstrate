// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation as the server stores it, for the panels that read one the chat does not hold
 * open (`useLiveConversation` answers for the one it does): its whole transcript, read once and
 * re-read on the conversation's session signal (the host matches this key), drawn as the thread's
 * messages (`chat-thread.ts`).
 */

import { useMemo } from "react";
import { queryOptions, skipToken, useQuery } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { parseTranscriptEntries } from "@appstrate/ui/transcript/state";
import { PATH_CHANGED } from "@appstrate/ui/transcript/use-transcript";
import { conversationTranscriptSource } from "./chat-route.ts";
import { createChatThread, type ChatThreadMessage } from "./chat-thread.ts";
import { useChatTransport, type ChatTransport } from "./runtime-context.ts";
import { useSessionAwaitingCreation } from "./session-creation.ts";

export function storedTranscriptQueryKey(
  orgId: string | undefined,
  id: string | null,
): readonly unknown[] {
  return [
    "get",
    "/api/orgs/{orgId}/chat/sessions/{id}/transcript",
    { params: { path: { orgId, id } } },
  ];
}

/** Every entry of the conversation; `null` when the caller has no such conversation. */
async function loadStoredTranscript(
  transport: ChatTransport,
  id: string,
): Promise<PublicTranscriptEntry[] | null> {
  const source = conversationTranscriptSource(transport, id);
  let entries: PublicTranscriptEntry[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await source.loadPage(after);
    if (!page) return null;
    if (page === PATH_CHANGED) {
      entries = [];
      after = null;
      continue;
    }
    const read = parseTranscriptEntries(page.data);
    entries.push(...read);
    const last = read[read.length - 1];
    if (!page.hasMore || !last) return entries;
    after = last.id;
  }
}

function storedTranscriptQuery(transport: ChatTransport | null | undefined, id: string | null) {
  return queryOptions({
    queryKey: storedTranscriptQueryKey(transport?.orgId, id),
    queryFn: transport && id ? () => loadStoredTranscript(transport, id) : skipToken,
    staleTime: Infinity,
  });
}

/**
 * The stored conversation `id` as thread messages: `undefined` until read, `null` when the server
 * holds no such conversation. `enabled: false` holds the read, keeping what the cache holds.
 */
export function useStoredConversation(id: string | null, enabled: boolean) {
  const transport = useChatTransport();
  // A conversation whose first turn has just left is not on the server yet.
  const awaitingCreation = useSessionAwaitingCreation(id);
  const query = useQuery({
    ...storedTranscriptQuery(transport, id),
    enabled: enabled && !awaitingCreation,
  });
  const entries = query.data;
  const messages = useMemo((): readonly ChatThreadMessage[] | null | undefined => {
    if (entries === undefined || entries === null) return entries;
    return createChatThread()({ entries, live: [], pending: [], running: false });
  }, [entries]);
  return {
    messages,
    error: query.error,
    retry: () => void query.refetch(),
    retrying: query.isFetching,
  };
}
