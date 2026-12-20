// SPDX-License-Identifier: Apache-2.0

/**
 * How full a conversation's context is, read from the `context` its turns' `turn_end` steps
 * carry: the same reading live and after a reload. A conversation no turn measured reads `null`.
 */

import { fractionOfWindow } from "@appstrate/ui/context-window";
import { chatSourceOf } from "./chat-thread.ts";
import type { ChatTurnEnd, TurnContext } from "./turn-end.ts";

/** Share of the summarizing threshold from which the gauge warns: quality drops well before it. */
const NEAR_RATIO = 0.8;

/** `full`: the history is past the threshold, so the engine summarizes it before the next request. */
export type ContextLevel = "ok" | "near" | "full";

export interface ConversationContext extends TurnContext {
  /** Share of {@link TurnContext.compactAt} clamped to 1: the fill and the level's scale. */
  ratio: number;
  level: ContextLevel;
  /** A turn of the conversation summarized the history: what precedes its kept part is summarized. */
  summarized: boolean;
  /** The model the measure was taken with, which may not be the one selected now. */
  modelId: string | null;
  modelLabel: string | null;
}

export function contextReading(context: TurnContext): Pick<ConversationContext, "ratio" | "level"> {
  if (context.tokens > context.compactAt) return { ratio: 1, level: "full" };
  const ratio = fractionOfWindow(context.tokens, context.compactAt);
  return { ratio, level: ratio >= NEAR_RATIO ? "near" : "ok" };
}

/**
 * The share of the threshold the gauge prints: unclamped past it (150 %), floored to a whole
 * percent under it, so a conversation just short of the threshold never reads 100 %.
 */
export function thresholdShare(context: Pick<TurnContext, "tokens" | "compactAt">): number {
  if (context.compactAt <= 0) return 0;
  const share = context.tokens / context.compactAt;
  return context.tokens > context.compactAt ? share : Math.floor(share * 100) / 100;
}

/** The newest measure; a turn still streaming has none, so the previous one stands. */
export function latestConversationContext(
  messages: readonly unknown[],
): ConversationContext | null {
  let measured: ChatTurnEnd | null = null;
  let summarized = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const source = chatSourceOf(messages[index]);
    if (source?.role !== "assistant") continue;
    if (!measured && source.end?.context !== undefined) measured = source.end;
    if (source.entries.some((entry) => entry.kind === "step" && entry.type === "compaction")) {
      summarized = true;
    }
    if (measured && summarized) break;
  }
  if (!measured?.context) return null;
  return {
    ...measured.context,
    ...contextReading(measured.context),
    summarized,
    modelId: measured.modelId ?? null,
    modelLabel: measured.modelLabel ?? null,
  };
}
