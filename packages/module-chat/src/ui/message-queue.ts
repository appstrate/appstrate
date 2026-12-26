// SPDX-License-Identifier: Apache-2.0

/**
 * Client-side queue of messages typed while the agent is still answering. The
 * server only ever sees ONE user message: when the turn ends, everything queued
 * is joined and sent together. A send that found another turn running comes back
 * at its head, and leaves alone when it is more than text. assistant-ui's own
 * `createMessageQueue` sends its items one by one, a turn each. Pure logic + a tiny
 * external store, so React reads it with `useSyncExternalStore` (no setState in
 * effects) and tests need no DOM.
 */

import type { AppendMessage } from "@assistant-ui/react";
import { namesAgent } from "./directive-send.ts";

export interface QueuedMessage {
  readonly text: string;
  /** The refused send, when its text is not all of it (files, a connect card's resume). */
  readonly append?: Pick<AppendMessage, "content" | "attachments" | "metadata">;
}

/** What a message says, its files aside: one paragraph per text. */
export function textOfMessage({ content }: Pick<AppendMessage, "content">): string {
  return joinQueued(content.flatMap((part) => (part.type === "text" ? [part.text] : [])));
}

export function queuedAgain({
  content,
  attachments,
  metadata,
}: Pick<AppendMessage, "content" | "attachments" | "metadata">): QueuedMessage {
  const text = textOfMessage({ content });
  const textAlone =
    (attachments ?? []).length === 0 && Object.keys(metadata?.custom ?? {}).length === 0;
  return textAlone ? { text } : { text, append: { content, attachments, metadata } };
}

/** Whether the message cannot be joined with others: one agent per message, files kept as sent. */
const leavesAlone = (item: QueuedMessage) => item.append !== undefined || namesAgent(item.text);

export interface QueueSnapshot {
  readonly items: readonly QueuedMessage[];
  /** The user pressed Stop during the current turn: its queue is held, not auto-sent. */
  readonly stopped: boolean;
}

/** Queued texts become one message, one paragraph each. */
export function joinQueued(items: readonly string[]): string {
  return items.join("\n\n");
}

/** The message the draft would leave in: the texts queued since the last one leaving alone, and it. */
export function draftInQueue(items: readonly QueuedMessage[], draft: string): string {
  const joined = items.filter((_, i) => !items.slice(i).some(leavesAlone));
  return joinQueued([...joined.map((item) => item.text), draft]);
}

/** Whether the draft can join the queue: a turn runs, text alone, no agent launch (none waits in a queue). */
export function canQueueDraft(input: {
  running: boolean;
  text: string;
  hasAttachments: boolean;
}): boolean {
  return (
    input.running && !input.hasAttachments && input.text.trim() !== "" && !namesAgent(input.text)
  );
}

export type FlushDecision = "send" | "hold" | "none";

/**
 * What to do when a render observes the running flag. Only the running → idle
 * edge matters; an error ending the turn still flushes (the user asked for the
 * messages), a Stop does not (they stopped for a reason).
 */
export function flushDecision(input: {
  wasRunning: boolean;
  running: boolean;
  snapshot: QueueSnapshot;
}): FlushDecision {
  if (!input.wasRunning || input.running || input.snapshot.items.length === 0) return "none";
  return input.snapshot.stopped ? "hold" : "send";
}

export interface MessageQueue {
  getSnapshot: () => QueueSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** Appends a text; blank text is ignored. Returns whether it was queued. */
  add: (text: string) => boolean;
  putBack: (message: QueuedMessage) => void;
  remove: (index: number) => void;
  take: () => QueuedMessage | undefined;
  markStopped: () => void;
  /** The turn ended without the queue being sent: forget the Stop, keep the items. */
  releaseStop: () => void;
}

export function createMessageQueue(): MessageQueue {
  let snapshot: QueueSnapshot = { items: [], stopped: false };
  const listeners = new Set<() => void>();
  const set = (next: QueueSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add: (text) => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      set({ ...snapshot, items: [...snapshot.items, { text: trimmed }] });
      return true;
    },
    putBack: (message) => set({ ...snapshot, items: [message, ...snapshot.items] }),
    remove: (index) => {
      if (index < 0 || index >= snapshot.items.length) return;
      set({ ...snapshot, items: snapshot.items.filter((_, i) => i !== index) });
    },
    take: () => {
      const { items } = snapshot;
      const [first] = items;
      if (!first) return undefined;
      const next = items.findIndex(leavesAlone);
      const count = next === 0 ? 1 : next === -1 ? items.length : next;
      set({ items: items.slice(count), stopped: false });
      return count === 1 ? first : { text: joinQueued(items.slice(0, count).map((i) => i.text)) };
    },
    markStopped: () => {
      if (!snapshot.stopped) set({ ...snapshot, stopped: true });
    },
    releaseStop: () => {
      if (snapshot.stopped) set({ ...snapshot, stopped: false });
    },
  };
}
