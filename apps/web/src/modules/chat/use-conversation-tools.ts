// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useLiveConversation } from "@appstrate/module-chat/live-conversation";
import { useStoredConversation } from "@appstrate/module-chat/stored-conversation";
import {
  conversationTools,
  type ConversationToolCall,
} from "@appstrate/module-chat/conversation-tools";
import { toolCallText } from "@appstrate/ui/transcript/rows";
import type { ShownCall } from "@appstrate/ui/transcript/tool-presentation";
import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import { useChatTranslate } from "./use-chat-runtime";

/**
 * The conversation's messages: as the open chat holds them (`useLiveConversation`), the turn in
 * flight included, else as the server stores them. `messages` is `undefined` until either answers,
 * `null` when the server holds no such conversation; `error` only while nothing is held.
 */
export function useConversationMessages(conversationId: string | null, active: boolean) {
  const live = useLiveConversation(conversationId, active);
  const stored = useStoredConversation(conversationId, active && live === undefined);
  const messages = live ? live.messages : stored.messages;
  return {
    messages,
    running: live?.running ?? false,
    error: messages === undefined ? stored.error : null,
  };
}

/** The conversation's calls, beside the messages they are read from ({@link useConversationMessages}). */
export function useConversationTools(conversationId: string | null, active: boolean) {
  const { messages, running, error } = useConversationMessages(conversationId, active);
  const tools = useMemo(
    () =>
      messages === undefined ? undefined : messages && conversationTools(messages, { running }),
    [messages, running],
  );
  return { tools, messages, error };
}

/** The call as its line in the thread shows it (`toolCallText`): label, target, what it acted on. */
export function useToolLabel() {
  const t = useChatTranslate();
  return (call: ConversationToolCall): ShownCall => toolCallText(call.item, t);
}

export function actsInSeveralSpaces(calls: readonly ConversationToolCall[]): boolean {
  return new Set(calls.map((call) => call.spaceId).filter(Boolean)).size > 1;
}

/** A call's outcome in a run's words, said only when it is not a plain success. */
export const TOOL_STATUS_LABEL: Record<Exclude<ToolPhase, "success">, string> = {
  running: "common:status.running",
  error: "common:status.failed",
};
