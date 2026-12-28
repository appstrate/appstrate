// SPDX-License-Identifier: Apache-2.0

/**
 * One model request outside any agent session: a system prompt, one user message, the text back.
 *
 * For a side call that rides a model the caller already resolved (the chat titles a conversation
 * on the model of its turn). No tools, and no reasoning level requested. Whether that switches
 * reasoning off depends on the API and the model: Anthropic Messages sends an explicit disable,
 * Mistral Conversations only what the model maps `off` to, and a model that cannot stop reasoning
 * (`off` mapped to null) thinks anyway. Its thinking is spent against `maxTokens` and never
 * returned as text: size the cap for it.
 */

import { PLATFORM_MODEL_TRANSPORT, tellingExhaustedQuota } from "./model-requests.ts";
import { prepareRequestedThinkingLevel } from "./pi-runner.ts";
import { clampThinkingLevel, streamSimple, type Api, type Model } from "./pi-sdk.ts";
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

/** With no level, Pi sends some always-reasoning Gemini models a budget of 0: Google refuses it. */
function lowestGoogleReasoning(model: Model<Api>) {
  if (model.api !== "google-generative-ai" || !model.reasoning) return {};
  const reasoning = clampThinkingLevel(model, "off");
  if (reasoning === "off") return {};
  return {
    reasoning,
    onPayload: (payload: unknown) => {
      const { config, ...request } = payload as {
        config: { thinkingConfig: { includeThoughts?: boolean; thinkingBudget?: number } };
      };
      const { includeThoughts: _unread, ...thinking } = config.thinkingConfig;
      // -1 is Pi knowing no budget for the level: the model would think as much as it likes.
      const thinkingConfig =
        thinking.thinkingBudget === -1 ? { thinkingLevel: reasoning.toUpperCase() } : thinking;
      return { ...request, config: { ...config, thinkingConfig } };
    },
  };
}

/** Throws when the provider answers with an error or the request is aborted. */
export async function completeText(input: CompleteTextInput): Promise<CompleteTextResult> {
  // The same request shape a session would send for this model (the codex base URL among it).
  const { model } = prepareRequestedThinkingLevel(input.model, "off");
  const message = await tellingExhaustedQuota(streamSimple)(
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
  ).result();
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
