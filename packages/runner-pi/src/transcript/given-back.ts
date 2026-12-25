// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * What the model is given back right after a summary: text the summary replaced and the loop still
 * needs word for word (the skills of a conversation, the instructions of a run). Pi's `context`
 * event adds it to each request and to no session: the next summary never reads it, and the
 * transcript never holds it as something that was said. It depends on the summary alone, so every
 * request that carries the summary sends the same bytes.
 */

import type { ExtensionFactory, PiCodingAgentSdk } from "../pi-sdk.ts";
import type { derivePiCompactionSettings } from "../pi-runner.ts";
import { headBoundary } from "../large-result/tool-output-spill.ts";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { piSummaryTokens, resolveSummaryCheckpoint, type SummaryCheckpoint } from "./history.ts";
import { contentText } from "./timing.ts";

const MAX_TOKENS = 25_000;

export interface GivenBack {
  text: string;
  tokens: number;
}

type ContextMessages = ReadonlyArray<{ role: string; content?: unknown }>;

/** Adds what `current` answers right after the summary of every request that carries one. */
function givenBackExtension(
  current: (messages: ContextMessages) => GivenBack | undefined | Promise<GivenBack | undefined>,
): ExtensionFactory {
  return (pi) => {
    pi.on("context", async ({ messages }) => {
      const at = messages.findIndex((message) => message.role === "compactionSummary");
      const given = at < 0 ? undefined : await current(messages as ContextMessages);
      if (!given) return undefined;
      const { timestamp } = messages[at]!;
      return {
        messages: messages.toSpliced(at + 1, 0, {
          role: "user",
          content: [{ type: "text", text: given.text }],
          timestamp,
        }),
      };
    });
  };
}

/** The tokens of `summary` as sent, and those left between what it leaves and the next summary. */
export function roomAfterSummary(
  pi: Pick<PiCodingAgentSdk, "convertToLlm" | "estimateTokens">,
  summary: { text: string; tokensAfter: number },
  {
    baseTokens,
    sizing: { compaction, contextWindow },
  }: { baseTokens: number; sizing: ReturnType<typeof derivePiCompactionSettings> },
): { summaryTokens: number; room: number } {
  const { reserveTokens, keepRecentTokens } = compaction.enabled
    ? compaction
    : { reserveTokens: 0, keepRecentTokens: 0 };
  const summaryTokens = piSummaryTokens(pi, summary.text);
  // Pi counts no system prompt in a summary it makes before the session's first request.
  const carried = Math.max(summary.tokensAfter, baseTokens + summaryTokens + keepRecentTokens);
  return { summaryTokens, room: contextWindow - reserveTokens - carried };
}

/** At most half of `room`: a summary always frees some for the conversation to go on. */
export function givenBackBudget(room: number): number {
  return Math.min(MAX_TOKENS, Math.floor(room / 2));
}

/** The longest start of `text` that `fits`, closed by an ellipsis; `undefined` when none does. */
export function startThatFits(text: string, fits: (start: string) => boolean): string | undefined {
  const start = (length: number) => `${text.slice(0, headBoundary(text, length))}…`;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(start(middle))) low = middle;
    else high = middle - 1;
  }
  return low > 0 ? start(low) : undefined;
}

const LEAD =
  "The start of this conversation was replaced by the summary above. Your instructions, word for word: go on following them.";
const LEAD_CUT = `${LEAD} Only their start fits here.`;

export interface PromptReturn {
  extension: ExtensionFactory;
  /**
   * The loop's newest summary is now `summary`. The tokens it occupies as sent, and the prompt
   * beside it when no text of `kept`, the user messages left after it, ends on it.
   */
  summarized(summary: { text: string; tokensAfter: number }, kept?: readonly string[]): number;
  /** The tokens of the prompt as the newest summary has it given back. */
  tokens(): number;
}

/** Gives an agent's `prompt` back after each summary, unless a user message left ends on it. */
export function createPromptReturn(
  prompt: string,
  pi: Pick<PiCodingAgentSdk, "convertToLlm" | "estimateTokens">,
  context: Parameters<typeof roomAfterSummary>[2],
): PromptReturn {
  let given: GivenBack | undefined;
  const heldBy = (texts: readonly string[]) => texts.some((text) => text.endsWith(prompt));
  const tokensOf = (text: string) =>
    pi.estimateTokens({ role: "user", content: [{ type: "text", text }], timestamp: 0 });

  return {
    extension: givenBackExtension((messages) =>
      heldBy(
        messages.flatMap(({ role, content }) => (role === "user" ? [contentText(content)] : [])),
      )
        ? undefined
        : given,
    ),
    summarized(summary, kept = []) {
      const { summaryTokens, room } = roomAfterSummary(pi, summary, context);
      const budget = givenBackBudget(room);
      const fits = (text: string) => tokensOf(text) <= budget;
      const whole = `${LEAD}\n\n${prompt}`;
      const start = fits(whole)
        ? undefined
        : startThatFits(prompt, (head) => fits(`${LEAD_CUT}\n\n${head}`));
      const text = fits(whole) ? whole : start && `${LEAD_CUT}\n\n${start}`;
      given = text ? { text, tokens: tokensOf(text) } : undefined;
      return summaryTokens + (heldBy(kept) ? 0 : (given?.tokens ?? 0));
    },
    tokens: () => given?.tokens ?? 0,
  };
}

/** What a host reads to choose what it gives back beside the newest summary. */
export interface SummarizedConversation {
  /** The conversation as stored, up to the summary's own step at least. */
  entries: readonly TranscriptEntry[];
  checkpoint: SummaryCheckpoint;
  /** The tokens left before the next summary ({@link givenBackBudget} is its share of them). */
  room: number;
  estimateTokens: PiCodingAgentSdk["estimateTokens"];
}

export type GiveBack = (conversation: SummarizedConversation) => GivenBack | undefined;

export interface ConversationReturn {
  extension: ExtensionFactory;
  /** The loop opens on the newest summary of `entries`, if any: the tokens given back beside it. */
  opened(): number;
  /**
   * The loop made a summary, on `entries` once `stored` settles, before the next request. The
   * tokens given back beside it; none when it was not stored.
   */
  summarized(stored: Promise<unknown>): Promise<number>;
}

/** Gives back what `giveBack` answers after each summary of `entries`, which its owner adds to. */
export function createConversationReturn(
  entries: readonly TranscriptEntry[],
  giveBack: GiveBack,
  pi: Pick<PiCodingAgentSdk, "convertToLlm" | "estimateTokens">,
  context: Parameters<typeof roomAfterSummary>[2],
  /** The tokens another return takes beside the same summary. */
  taken: () => number,
): ConversationReturn {
  let given: Promise<GivenBack | undefined> = Promise.resolve(undefined);
  const newest = (): GivenBack | undefined => {
    const checkpoint = resolveSummaryCheckpoint(entries);
    if (!checkpoint) return undefined;
    const { room } = roomAfterSummary(pi, checkpoint, context);
    return giveBack({
      entries,
      checkpoint,
      room: room - taken(),
      estimateTokens: pi.estimateTokens,
    });
  };
  return {
    extension: givenBackExtension(() => given),
    opened() {
      const opening = newest();
      given = Promise.resolve(opening);
      return opening?.tokens ?? 0;
    },
    async summarized(stored) {
      given = stored.then(newest, () => undefined);
      return (await given)?.tokens ?? 0;
    },
  };
}
