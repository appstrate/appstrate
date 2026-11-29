// SPDX-License-Identifier: Apache-2.0

/**
 * One model request outside any agent session: a system prompt, one user message, the text back.
 *
 * For a side call that rides a model the caller already resolved (the chat titles a conversation
 * on the model of its turn). No tools, and no reasoning level requested. Whether that switches
 * reasoning off depends on the API: Anthropic Messages sends an explicit disable, Mistral
 * Conversations only when the model maps an `off` level, so a model that reasons by default may
 * still think. Its thinking is spent against `maxTokens` and never returned as text: size the cap
 * for it.
 */

import { prepareRequestedThinkingLevel } from "./pi-runner.ts";
import { completeSimple, type Api, type Model } from "./pi-sdk.ts";
import type { PiTokenCounts } from "./pi-model.ts";

export interface CompleteTextInput {
  model: Model<Api>;
  systemPrompt: string;
  prompt: string;
  /** The credential Pi sends: a provider key or OAuth token, or the inert `proxy` key. */
  apiKey: string;
  /** Request headers merged over the provider's, e.g. the llm-proxy bearer. */
  headers?: Record<string, string>;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface CompleteTextResult {
  /** The answer's text parts, joined and trimmed. */
  text: string;
  usage: PiTokenCounts;
}

/** Throws when the provider answers with an error or the request is aborted. */
export async function completeText(input: CompleteTextInput): Promise<CompleteTextResult> {
  // The same request shape a session would send for this model (the codex base URL among it).
  const { model } = prepareRequestedThinkingLevel(input.model, "off");
  const message = await completeSimple(
    model,
    {
      systemPrompt: input.systemPrompt,
      messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
    },
    {
      apiKey: input.apiKey,
      maxTokens: input.maxTokens,
      ...(input.headers ? { headers: input.headers } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(message.errorMessage ?? `model request ${message.stopReason}`);
  }
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  const { input: inputTokens, output, cacheRead, cacheWrite } = message.usage;
  return { text, usage: { input: inputTokens, output, cacheRead, cacheWrite } };
}
