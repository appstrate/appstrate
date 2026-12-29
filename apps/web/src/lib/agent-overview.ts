// SPDX-License-Identifier: Apache-2.0

/** The most recent write across both memory tiers: a pinned slot's update or creation, an archive entry's creation. */
export function latestMemoryDate(
  pinned: readonly { updatedAt: string | null; createdAt: string | null }[],
  memories: readonly { createdAt: string | null }[],
): string | undefined {
  return [
    ...pinned.flatMap((item) => [item.updatedAt, item.createdAt]),
    ...memories.map((item) => item.createdAt),
  ]
    .filter((date): date is string => Boolean(date))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

/** The URL names of an agent's runs tab list (`usePanelListParams`). */
export const AGENT_RUN_PARAMS = {
  level: "agentRunLevel",
  mode: "agentRunMode",
  status: "agentRunStatus",
  user: "agentRunUser",
  period: "agentRunPeriod",
  read: "agentRunRead",
  messages: "agentRunMessages",
  q: "agentRunSearch",
} as const;

/** Those of its conversations tab: narrowing one list leaves the other as it was. */
export const AGENT_CONVERSATION_PARAMS = {
  level: "agentConversationLevel",
  status: "agentConversationStatus",
  user: "agentConversationUser",
  period: "agentConversationPeriod",
  read: "agentConversationRead",
  todo: "agentConversationToDo",
  q: "agentConversationSearch",
} as const;

/** An overview counter's link query: its tab narrowed by `filter` alone, nothing left over. */
export function counterQuery(
  current: string,
  hash: "#runs" | "#memory",
  filter?: readonly [name: string, value: string],
): URLSearchParams {
  const search = new URLSearchParams(current);
  if (hash === "#runs") for (const name of Object.values(AGENT_RUN_PARAMS)) search.delete(name);
  if (hash === "#memory") search.delete("agentMemory");
  if (filter) search.set(...filter);
  return search;
}
