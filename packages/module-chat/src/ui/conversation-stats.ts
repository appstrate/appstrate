// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's record, read from its turns' steps: the models that closed them, the context
 * the last measured one carried, and the summaries made of the history.
 */

import { chatSourceOf } from "./chat-thread.ts";
import { turnFailed } from "./turn-end.ts";
import { latestConversationContext, type ConversationContext } from "./turn-context.ts";

export interface ConversationModelUse {
  modelId: string;
  /** The display name the newest of its turns froze. */
  label: string;
  turns: number;
  /** Of those, the turns that failed (`turnFailed`): they answered nothing, or were cut short. */
  failed: number;
}

export interface ConversationStats {
  /** In order of first use. */
  models: ConversationModelUse[];
  context: ConversationContext | null;
  /** How many times the history was summarized, and the last turn (1-based) that did; null for never. */
  summaries: { count: number; lastTurn: number } | null;
}

export function conversationStats(messages: readonly unknown[]): ConversationStats {
  const models = new Map<string, ConversationModelUse>();
  const summaries = { count: 0, lastTurn: 0 };
  let number = 0;
  for (const message of messages) {
    const source = chatSourceOf(message);
    if (source?.role !== "assistant") continue;
    number += 1;
    const made = source.entries.filter(
      (entry) => entry.kind === "step" && entry.type === "compaction",
    ).length;
    if (made > 0) {
      summaries.count += made;
      summaries.lastTurn = number;
    }
    const turn = source.end;
    if (!turn?.modelId) continue;
    const use = models.get(turn.modelId) ?? {
      modelId: turn.modelId,
      label: "",
      turns: 0,
      failed: 0,
    };
    use.label = turn.modelLabel ?? turn.modelId;
    use.turns += 1;
    if (turnFailed(turn)) use.failed += 1;
    models.set(turn.modelId, use);
  }
  return {
    models: [...models.values()],
    context: latestConversationContext(messages),
    summaries: summaries.count > 0 ? summaries : null,
  };
}
