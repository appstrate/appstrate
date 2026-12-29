// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { tracedReplies } from "@appstrate/module-chat/conversation-trace";
import { useLiveConversation } from "@appstrate/module-chat/live-conversation";
import { useStoredConversation } from "@appstrate/module-chat/stored-conversation";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { useReplyRuns } from "./use-conversation-lists";

/**
 * The conversation's messages: as the open chat holds them (`useLiveConversation`), the turn in
 * flight included, else as the server stores them. `messages` is `undefined` until either answers,
 * `null` when the server holds no such conversation; `error` only while nothing is held.
 */
export function useConversationMessages(conversationId: string | null) {
  const live = useLiveConversation(conversationId);
  const stored = useStoredConversation(conversationId, live === undefined);
  const messages = live ? live.messages : stored.messages;
  return { messages, error: messages === undefined ? stored.error : null };
}

/**
 * The conversation's replies, as {@link useConversationMessages} its messages, and the runs that
 * wrote them. `spanning`: its calls acted in several spaces, so each names its own.
 */
export function useConversationReplies(conversationId: string | null) {
  const { messages, error } = useConversationMessages(conversationId);
  const replies = useMemo(() => messages && tracedReplies(messages), [messages]);
  const runs = useReplyRuns(
    conversationId,
    (replies ?? []).flatMap(({ runId }) => runId ?? []),
  );
  const spanning = useMemo(() => {
    const items = (replies ?? []).flatMap((reply) => reply.items);
    const spaces = items.flatMap((item) => (item.kind === "tool" && callSpaceOf(item)) || []);
    return new Set(spaces).size > 1;
  }, [replies]);
  return { replies, runs, spanning, error };
}
