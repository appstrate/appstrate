// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { tracedReplies } from "@appstrate/module-chat/conversation-trace";
import { useLiveConversation } from "@appstrate/module-chat/live-conversation";
import { useStoredConversation } from "@appstrate/module-chat/stored-conversation";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import { useNamedRuns } from "./use-conversation-lists";

/**
 * The conversation's messages: as the open chat holds them (`useLiveConversation`), the turn in
 * flight included, else as the server stores them. `messages` is `undefined` until either answers,
 * `null` when the server holds no such conversation; `whole`: all of them; `failure` only while
 * nothing is held.
 */
export function useConversationMessages(conversationId: string | null) {
  const live = useLiveConversation(conversationId);
  const stored = useStoredConversation(conversationId, live === undefined);
  const { error, retry, retrying } = stored;
  const messages = live ? live.messages : stored.messages;
  return {
    messages,
    whole: live?.whole ?? true,
    failure: messages === undefined && error ? { error, retry, retrying } : null,
  };
}

/**
 * The conversation's replies, as {@link useConversationMessages} its messages, and the `runs` that
 * wrote them or that they launched ({@link useNamedRuns}). `spanning`: its calls acted in several
 * spaces, so each names its own.
 */
export function useConversationReplies(conversationId: string | null) {
  const { messages, whole, failure } = useConversationMessages(conversationId);
  const { replies, runIds, spanning } = useMemo(() => {
    const replies = messages && tracedReplies(messages);
    const calls = (replies ?? [])
      .flatMap(({ items }) => items)
      .flatMap((item) => (item.kind === "tool" ? [item] : []));
    const wrote = (replies ?? []).flatMap(({ runId }) => runId ?? []);
    const launched = calls.flatMap((call) => runCallOf(call)?.runId ?? []);
    return {
      replies,
      runIds: [...new Set([...wrote, ...launched])],
      spanning: new Set(calls.flatMap((call) => callSpaceOf(call) ?? [])).size > 1,
    };
  }, [messages]);
  return { replies, whole, spanning, failure, ...useNamedRuns(conversationId, runIds) };
}
