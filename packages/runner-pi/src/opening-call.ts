// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * A loop that opens on a call its host chose: the first assistant message holds that call alone and
 * no model is asked for it. The loop runs the tool, and asks its model only when the result does not
 * end the turn; it then reads the call and its result as an earlier message of its own.
 */

import { ZERO_MODEL_COST } from "./model-compat.ts";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ExtensionFactory,
} from "./pi-sdk.ts";
import type { PiAgentSession } from "./pi-session.ts";

export interface OpeningCall {
  /** `^[a-zA-Z0-9_-]{1,64}$`, what every provider takes as a call's id. */
  id: string;
  /** A tool of the loop, as its model names it. */
  name: string;
  arguments: Record<string, unknown>;
}

/** The provider an opening message names: none of a session's, so that Pi reads it as another's. */
const HOST_PROVIDER = "appstrate";

/** Whether no model wrote `message`: the host opened the loop on it. */
export const isOpeningMessage = (message: { provider?: string }): boolean =>
  message.provider === HOST_PROVIDER;

/**
 * What Google takes as the signature of a call its model did not make. Gemini 3 and later refuse a
 * request whose current turn holds a call with none.
 */
const GEMINI_FOREIGN_CALL = "skip_thought_signature_validator";

type ToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

/** Of a Gemini request, what the signature of a call is written on. */
interface GeminiPayload {
  contents?: { parts?: { functionCall?: { id?: string } }[] }[];
}

/** `payload`, a request to Gemini, with the call `id` signed; `undefined` for another provider's. */
function signedForGemini(payload: unknown, id: string): object | undefined {
  const { contents } = (payload ?? {}) as GeminiPayload;
  if (!Array.isArray(contents)) return undefined;
  return {
    ...(payload as object),
    contents: contents.map((turn) => ({
      ...turn,
      parts: turn.parts?.map((part) =>
        part.functionCall?.id === id ? { ...part, thoughtSignature: GEMINI_FOREIGN_CALL } : part,
      ),
    })),
  };
}

function openingMessage({ id, name, arguments: args }: OpeningCall): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args as ToolCall["arguments"] }],
    api: HOST_PROVIDER,
    provider: HOST_PROVIDER,
    model: HOST_PROVIDER,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { ...ZERO_MODEL_COST, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

/**
 * Opens the first loop of the session on `call`. Installed once its prompt is prepared: the summary
 * Pi may write before asks its model through the same function. A loop takes that function as it
 * starts, so what follows the opening goes to the model's own, whoever holds this one.
 */
export function openingCallExtension(
  call: OpeningCall,
  agentOf: () => Pick<PiAgentSession["agent"], "streamFunction">,
): ExtensionFactory {
  let made = false;
  return (pi) => {
    pi.on("before_provider_request", ({ payload }) => signedForGemini(payload, call.id));
    pi.on("before_agent_start", () => {
      if (made) return;
      const agent = agentOf();
      const ask = agent.streamFunction;
      agent.streamFunction = (model, context, options) => {
        if (made) return ask(model, context, options);
        made = true;
        agent.streamFunction = ask;
        const message = openingMessage(call);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "toolUse", message });
        stream.end(message);
        return stream;
      };
    });
  };
}
