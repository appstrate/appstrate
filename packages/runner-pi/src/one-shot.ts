// SPDX-License-Identifier: Apache-2.0

/**
 * One model request outside any agent session: a system prompt, one user message, the text back.
 *
 * For a side call that rides a model the caller already resolved (the chat titles a conversation
 * on the model of its turn). No tools, and no reasoning wanted. Whether that switches reasoning off
 * depends on the API and the model: Anthropic Messages sends an explicit disable, Mistral
 * Conversations only what the model maps `off` to, and a model that cannot stop reasoning (`off`
 * mapped to null) thinks anyway, on Google's API at its lowest level. Its thinking is spent
 * against `maxTokens` and never returned as text: size the cap for it.
 */

import { PLATFORM_MODEL_TRANSPORT } from "./model-requests.ts";
import { prepareRequestedThinkingLevel } from "./pi-runner.ts";
import { clampThinkingLevel, completeSimple, type Api, type Model } from "./pi-sdk.ts";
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
  /** Transport of the request. Absent: the global `fetch`. */
  fetch?: typeof fetch;
}

export interface CompleteTextResult {
  /** The answer's text parts, joined and trimmed. */
  text: string;
  usage: PiTokenCounts;
}

type GoogleThinking = {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
};

/**
 * The options that ask a Gemini model that cannot stop reasoning for its lowest level. Without a
 * level Pi sends some of them a budget of 0, which Google refuses.
 */
function lowestGoogleReasoning(
  model: Model<Api>,
): Pick<NonNullable<Parameters<typeof completeSimple>[2]>, "reasoning" | "onPayload"> {
  if (model.api !== "google-generative-ai" || !model.reasoning) return {};
  const lowest = clampThinkingLevel(model, "off");
  if (lowest === "off") return {};
  return {
    reasoning: lowest,
    onPayload: (payload) => {
      const request = payload as { config: { thinkingConfig: GoogleThinking } };
      // No summary of the thinking: nothing here reads it.
      const { includeThoughts: _summary, ...thinking } = request.config.thinkingConfig;
      // -1 is Pi knowing no budget for the level: the model would think as much as it likes.
      const thinkingConfig =
        thinking.thinkingBudget === -1 ? { thinkingLevel: lowest.toUpperCase() } : thinking;
      return { ...request, config: { ...request.config, thinkingConfig } };
    },
  };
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
      ...(input.fetch ? { fetch: input.fetch } : {}),
      transport: PLATFORM_MODEL_TRANSPORT,
      ...lowestGoogleReasoning(model),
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
