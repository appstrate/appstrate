// SPDX-License-Identifier: Apache-2.0

// The skills and agents the composer offers; the panel, the pill and the `/` menu share one entry.

import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  chatCommandsSchema,
  type ChatAgentCommand,
  type ChatCommands,
} from "@appstrate/shared-types/chat/commands";
import { chatPath } from "./chat-route.ts";
import {
  conversationTurnCan,
  limitedSpaceOf,
  useConversationScope,
  type ConversationScope,
} from "./conversation-scope.ts";
import {
  useChatHost,
  useChatTransport,
  type ChatHost,
  type ChatTransport,
} from "./runtime-context.ts";

/** `spaceId`: a limited conversation's origin space, absent for the acting set. */
export async function fetchChatCommands(
  transport: ChatTransport,
  spaceId: string | undefined,
): Promise<ChatCommands> {
  const query = spaceId ? `?${new URLSearchParams({ spaceId })}` : "";
  const res = await transport.request(`${chatPath(transport, "/commands")}${query}`);
  return chatCommandsSchema.parse(await res.json());
}

function chatCommandsQueryKey(
  orgId: string | undefined,
  spaceId: string | null,
): readonly unknown[] {
  return ["packages", "chat-commands", orgId, spaceId];
}

/**
 * What a conversation of `scope` offers its reader, in the chat and on the page of a message's run.
 * Under the shell's `["packages"]` prefix, so a package write refreshes it. Otherwise fresh for
 * five minutes: the catalogue changes only on a package write, and a run's line reads it too.
 */
export function chatCommandsQuery(
  transport: ChatTransport | null | undefined,
  scope: Pick<ConversationScope, "restricted" | "originSpaceId">,
  host: Pick<ChatHost, "actingSpaceIds" | "can" | "canIn">,
) {
  const spaceId = limitedSpaceOf(scope);
  return queryOptions({
    queryKey: chatCommandsQueryKey(transport?.orgId, spaceId ?? null),
    queryFn: () => fetchChatCommands(transport!, spaceId),
    // The route's gate: a space where the chat acts (`can` reads only those). A reader has none.
    enabled: !!transport && conversationTurnCan(scope, host)("chat:write"),
    staleTime: COMMANDS_STALE_MS,
  });
}

export function useChatCommands(wanted: boolean) {
  const query = chatCommandsQuery(useChatTransport(), useConversationScope(), useChatHost());
  return useQuery({ ...query, enabled: wanted && query.enabled });
}

const COMMANDS_STALE_MS = 5 * 60_000;

/**
 * How an agent is looked up in the commands data: by its prompt name (one per agent and space),
 * or by its package id, in `spaceId` when the caller knows the space.
 */
export type AgentRef = { promptName: string } | { packageId: string; spaceId?: string };

/** Whether `agent` is the entry `agentRef` names. */
function matchesAgentRef(agent: ChatAgentCommand, agentRef: AgentRef): boolean {
  if ("promptName" in agentRef) return agent.name === agentRef.promptName;
  return (
    agent.packageId === agentRef.packageId &&
    (agentRef.spaceId === undefined || agent.spaceId === agentRef.spaceId)
  );
}

/**
 * The commands entry of an agent (its key is shared with the `/` menu); none for `undefined`.
 * Named with a space, it is that space's install, or none when the agent is not offered there;
 * named without one, an agent installed in several spaces is read from its first entry, whose
 * per-install facts (its integrations) may be another space's.
 */
export function useKnownAgent(agentRef: AgentRef | undefined): ChatAgentCommand | undefined {
  const { data } = useChatCommands(agentRef !== undefined);
  if (!agentRef) return undefined;
  return data?.agents.find((agent) => matchesAgentRef(agent, agentRef));
}
