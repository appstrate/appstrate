// SPDX-License-Identifier: Apache-2.0

import { branchEnd } from "@appstrate/core/run-branch";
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

/** Each of `messages`, newest first, under the one it continues. */
function place<T extends MessageRow>(messages: readonly T[]) {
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

  return { placed, roots };
}

/**
 * The branch that ends on the message `end`, oldest first. `messages`: all those of its conversation
 * the reader may read, newest first, as the run lists order them.
 */
export function branchTo<T extends MessageRow>(
  messages: readonly T[],
  end: string,
): ConversationTurn<T>[] {
  const { placed, roots } = place(messages);
  let at = placed.get(end) ?? null;
  const thread: ConversationTurn<T>[] = [];
  for (; at; at = at.parent) {
    const { message, gap, parent } = at;
    const choices = (parent?.children ?? roots).map((sibling) => sibling.message);
    thread.unshift({ message, gap, choices });
  }
  return thread;
}

/**
 * Whether a message of `thread` above `id` is unread, those above another of `shown` left to that one.
 * Reading `id` reads none past a deleted one, which nothing leads through any more.
 */
export function unreadAbove(
  thread: readonly ConversationTurn<Pick<EnrichedRun, "id" | "unread">>[],
  id: string,
  shown: ReadonlySet<string>,
): boolean {
  let at = thread.findIndex(({ message }) => message.id === id);
  while (at > 0 && thread[at]!.gap !== "deleted") {
    at -= 1;
    const { message } = thread[at]!;
    if (shown.has(message.id)) return false;
    if (message.unread) return true;
  }
  return false;
}

/** The branch the message `target` is on, down to the last message under it ({@link branchEnd}). */
export function conversationThread<T extends MessageRow>(
  messages: readonly T[],
  target: string,
): ConversationTurn<T>[] {
  const listed = [...place(messages).placed.values()].map(({ message, parent }) => ({
    id: message.id,
    parentId: parent?.message.id ?? null,
  }));
  return branchTo(messages, branchEnd(listed, target));
}
