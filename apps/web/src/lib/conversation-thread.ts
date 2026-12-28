// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

type MessageRow = Pick<EnrichedRun, "id" | "previous_response_id" | "conversation_id">;

export interface ConversationTurn<T> {
  message: T;
  /** Why the message it continues is not above it; null when it is, or when it continues none. */
  gap: "deleted" | "unreadable" | null;
  /** The messages that compete for its place, itself included, oldest first. */
  choices: T[];
}

interface Placed<T> {
  message: T;
  gap: ConversationTurn<T>["gap"];
  parent: Placed<T> | null;
  children: Placed<T>[];
}

/**
 * The branch of a conversation that `target` is in, oldest first, down to its most recent end.
 * `messages`: all those the reader may read, newest first, as the run lists order them. A null or
 * unknown `target` is the most recent one.
 */
export function conversationThread<T extends MessageRow>(
  messages: readonly T[],
  target: string | null,
): ConversationTurn<T>[] {
  const placed = new Map<string, Placed<T>>();
  /** What the messages that continue an unreadable one hang from, by the id of that one. */
  const aboveUnreadable = new Map<string, Placed<T> | null>();
  const roots: Placed<T>[] = [];
  let latest: Placed<T> | null = null;

  // A message only ever hangs from one placed before it: no loop, whatever the rows say.
  for (const message of [...messages].reverse()) {
    if (placed.has(message.id)) continue;
    const previousId = message.previous_response_id;
    let parent: Placed<T> | null = null;
    let gap: Placed<T>["gap"] = null;
    if (previousId !== null) {
      parent = placed.get(previousId) ?? null;
      if (!parent) {
        gap = "unreadable";
        if (!aboveUnreadable.has(previousId)) aboveUnreadable.set(previousId, latest);
        parent = aboveUnreadable.get(previousId)!;
      }
    } else if (message.conversation_id !== null) {
      // The message it continued was deleted: its conversation alone still says there was one.
      gap = "deleted";
      parent = latest;
    }
    latest = { message, gap, parent, children: [] };
    (parent?.children ?? roots).push(latest);
    placed.set(message.id, latest);
  }

  const start = (target !== null && placed.get(target)) || latest;
  const branch: Placed<T>[] = [];
  for (let at = start; at; at = at.parent) branch.unshift(at);
  const latestChild = (of: Placed<T> | null) => of?.children[of.children.length - 1];
  for (let at = latestChild(start); at; at = latestChild(at)) branch.push(at);
  return branch.map(({ message, gap, parent }) => ({
    message,
    gap,
    choices: (parent?.children ?? roots).map((sibling) => sibling.message),
  }));
}
