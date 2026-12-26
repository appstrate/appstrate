// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's generated title (#2466).
 *
 * A session first takes its first user message, cut, as a title (`titleFromText`). Once the first
 * turn has an answer, one short side call on the turn's own model, credential and metering names
 * the conversation from that exchange, and the generated title replaces the cut one unless the
 * title changed meanwhile. Once per conversation: a later turn, a regeneration or a rename never
 * calls the model.
 *
 * A dedicated prompt over the first exchange alone, not a fork of the turn's prefix: the chat's
 * system prompt and tools run to thousands of tokens, a cache hit needs them byte-identical
 * (tools and reasoning included), and not every provider caches. Any failure keeps the cut title.
 */

import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { getErrorMessage } from "@appstrate/core/errors";
import { completeText } from "@appstrate/runner-pi";
import { logger } from "../../lib/logger.ts";
import { applyGeneratedTitle, readSessionTitle, titleFromText } from "./conversation.ts";
import { recordChatUsage } from "./model-access.ts";
import {
  inlineUsageRecord,
  type ResolvedPiChatModelBinding,
} from "@appstrate/runner-pi/model-binding";

export const TITLE_SYSTEM_PROMPT =
  "You write the title of a conversation between a user and an assistant. Reply with the title " +
  "only: 3 to 7 words, in the language the user writes in, naming the subject of the request. " +
  "No quotes, no emoji, no trailing punctuation.";

/** How much of each side of the exchange the prompt carries. */
const EXCERPT_CHARS = 1_000;
/**
 * A cap, not a spend: the title is a handful of tokens. It still leaves room for reasoning: a model
 * that cannot switch it off (its catalog maps `off` to null, e.g. GLM-5.3-Flash) reasons here too,
 * and the thinking counts against this cap. At 100, GLM-5.3-Flash stopped on `length` after some
 * 430 characters of thinking and no text; at 1,000 it answered in about 125 tokens.
 */
export const TITLE_MAX_TOKENS = 1_000;
/** Past this the call is abandoned and the cut title stays. */
const TITLE_TIMEOUT_MS = 20_000;

function excerpt(text: string): string {
  return text.length <= EXCERPT_CHARS ? text : `${text.slice(0, EXCERPT_CHARS).trimEnd()}…`;
}

/** The user message of the call: the first exchange, each side cut, tool results left out. */
export function titlePrompt(userText: string, assistantText: string): string {
  const sides = [`<user_message>\n${excerpt(userText)}\n</user_message>`];
  if (assistantText) sides.push(`<assistant_reply>\n${excerpt(assistantText)}\n</assistant_reply>`);
  return sides.join("\n\n");
}

/**
 * The model's answer as a title, null when nothing is left: its first non-empty line, without
 * markdown emphasis, a "Title:" label, wrapping quotes or closing punctuation, then the same
 * capitalisation and 60-character cut as a title taken from a message.
 */
export function cleanGeneratedTitle(raw: string): string | null {
  const line = raw
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const cleaned = line
    .replace(/^#+\s*/, "")
    .replace(/\*\*|__/g, "")
    .replace(/^(title|titre)\s*:\s*/i, "")
    .replace(/^["'`«“‘\s]+/u, "")
    .replace(/["'`»”’\s.:;,…]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  return titleFromText(cleaned);
}

export interface FirstTurnTitleInput {
  sessionId: string;
  orgId: string;
  userId: string;
  /** The title the session took from its first message: the only one a generated title replaces. */
  derived: string | null;
  /** What the user's first message says, or what they answered on the card it opens on. */
  userText: string;
  /** What the first turn answered (its last assistant message's text). */
  answerText: string;
  /** What the title is written with: its spend is the conversation's, of no message. */
  binding: ResolvedPiChatModelBinding;
  /** Appstrate preset id, for the usage row of an inline-metered call. */
  presetId: string;
  /** The subscription an inline-metered call spends; llm-proxy meters its own. */
  credentialId: string | null;
}

/** Seams for tests; production takes the defaults. */
export interface FirstTurnTitleDeps {
  complete?: typeof completeText;
  readTitle?: typeof readSessionTitle;
  applyTitle?: typeof applyGeneratedTitle;
  notify?: typeof notifySessionUpdate;
  recordUsage?: typeof recordChatUsage;
  timeoutMs?: number;
}

export type FirstTurnTitleOutcome = "titled" | "kept" | "skipped" | "empty" | "failed";

/** Never throws: every failure keeps the cut title. */
export async function titleFirstTurn(
  input: FirstTurnTitleInput,
  deps: FirstTurnTitleDeps = {},
): Promise<FirstTurnTitleOutcome> {
  const {
    complete = completeText,
    readTitle = readSessionTitle,
    applyTitle = applyGeneratedTitle,
    notify = notifySessionUpdate,
    recordUsage = recordChatUsage,
    timeoutMs = TITLE_TIMEOUT_MS,
  } = deps;
  const signal = () => notify(input.sessionId, input.orgId, input.userId);
  const log = { sessionId: input.sessionId, orgId: input.orgId };
  try {
    const assistantText = input.answerText.trim();
    if (!input.userText && !assistantText) return "skipped";
    // Read before spending: a title already changed (a rename, a title set at creation) is final.
    if ((await readTitle(input.sessionId)) !== input.derived) return "skipped";

    const { binding } = input;
    const startedAt = Date.now();
    const result = await complete({
      model: binding.model,
      systemPrompt: TITLE_SYSTEM_PROMPT,
      prompt: titlePrompt(input.userText, assistantText),
      // Sent as the turn's requests are.
      ...(binding.authMode === "proxy"
        ? {
            apiKey: binding.runtimeApiKey,
            ...(binding.dispatch ? { fetch: binding.dispatch } : {}),
          }
        : { apiKey: await binding.requests.auth.current(), fetch: binding.requests.fetch }),
      maxTokens: TITLE_MAX_TOKENS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const usage = inlineUsageRecord(
      binding,
      {
        orgId: input.orgId,
        userId: input.userId,
        chatSessionId: input.sessionId,
        presetId: input.presetId,
      },
      [result.usage],
      Date.now() - startedAt,
    );
    if (usage) {
      void recordUsage({ ...usage, credentialId: input.credentialId }).then(
        signal,
        (err: unknown) =>
          logger.warn("chat title metering failed", { ...log, error: getErrorMessage(err) }),
      );
    }

    const title = cleanGeneratedTitle(result.text);
    if (title === null) {
      logger.info("chat title generation returned no title", log);
      return "empty";
    }
    if (!(await applyTitle(input.sessionId, input.derived, title))) return "kept";
    signal();
    logger.info("chat title generated", { ...log, durationMs: Date.now() - startedAt });
    return "titled";
  } catch (err) {
    logger.warn("chat title generation failed", {
      ...log,
      error: getErrorMessage(err),
    });
    return "failed";
  }
}
