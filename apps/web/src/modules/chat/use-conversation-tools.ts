// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useLiveConversation } from "@appstrate/module-chat/live-conversation";
import { useStoredConversation } from "@appstrate/module-chat/stored-conversation";
import {
  conversationTools,
  type ConversationToolCall,
  type ConversationTools,
} from "@appstrate/module-chat/conversation-tools";
import { toolCallText } from "@appstrate/ui/transcript/rows";
import type { ShownCall } from "@appstrate/ui/transcript/tool-presentation";
import { isRunLaunchCall } from "@appstrate/ui/transcript/run-call";
import type { ToolPhase } from "@appstrate/ui/transcript/tool-result";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { matchesSearch } from "../../lib/strings";
import { useChatTranslate } from "./use-chat-runtime";

/**
 * The conversation's messages: as the open chat holds them (`useLiveConversation`), the turn in
 * flight included, else as the server stores them. `messages` is `undefined` until either answers,
 * `null` when the server holds no such conversation; `error` only while nothing is held.
 */
function useConversationMessages(conversationId: string | null, active: boolean) {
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

/**
 * The call as its line in the thread shows it (`toolCallText`): label, target, what it acted on. A
 * launch of a saved agent names it as the Agents tab does, not by the id it was called with.
 */
export function useToolLabel(active: boolean) {
  const t = useChatTranslate();
  const agentName = useRunAgentName({ spanning: true, enabled: active });
  return ({ item }: ConversationToolCall): ShownCall => {
    const shown = toolCallText(item, t);
    if (!shown.idText || !isRunLaunchCall(item.name, item.arguments)) return shown;
    const agent = { packageId: shown.idText, package_ephemeral: false, agent_name: null };
    return { ...shown, idText: agentName(agent) };
  };
}

export function actsInSeveralSpaces(calls: readonly ConversationToolCall[]): boolean {
  return new Set(calls.map((call) => call.spaceId).filter(Boolean)).size > 1;
}

/** A call's outcome in a run's words, said only when it is not a plain success. */
export const TOOL_STATUS_LABEL: Record<Exclude<ToolPhase, "success">, string> = {
  running: "common:status.running",
  error: "common:status.failed",
};

export type CallsFilter = "actions" | "all" | "failures";

const KEEPS: Record<CallsFilter, (call: ConversationToolCall) => boolean> = {
  actions: (call) => !call.lookup,
  all: () => true,
  failures: (call) => call.status === "error",
};

/** The turns holding a call `filter` keeps and `search` finds in what its line shows, the latest first. */
export function filterCalls(
  turns: ConversationTools["turns"],
  { filter, search }: { filter: CallsFilter; search: string },
  show: (call: ConversationToolCall) => ShownCall,
) {
  return [...turns].reverse().flatMap((turn) => {
    const calls = turn.calls.filter(KEEPS[filter]).flatMap((call) => {
      const shown = show(call);
      const { label, idText, subject } = shown;
      const found = matchesSearch(search, [label, idText, subject?.display_name]);
      return found ? [{ call, shown }] : [];
    });
    return calls.length > 0 ? [{ ...turn, calls }] : [];
  });
}
