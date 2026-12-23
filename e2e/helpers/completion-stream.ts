// SPDX-License-Identifier: Apache-2.0

/**
 * One streamed OpenAI Chat Completions answer, as the scripted models of the tests send it: a
 * `chat.completion.chunk` carrying the reply (text or tool calls), a closing chunk with its
 * `finish_reason` and usage, then `[DONE]`.
 */

export interface CompletionToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export type CompletionAnswer = string | CompletionToolCall | CompletionToolCall[];

/** One `chat.completion.chunk`; the one that says why the answer ended carries its usage. */
export function completionFrame(
  delta: Record<string, unknown>,
  finishReason: "stop" | "tool_calls" | null = null,
  { id = "chatcmpl-1", model = "scripted" } = {},
): Record<string, unknown> {
  return {
    id,
    model,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason
      ? { usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }
      : {}),
  };
}

/** The `text/event-stream` body answering `model` with `answer`. */
export function completionStream(id: string, model: string, answer: CompletionAnswer): string {
  const toolCalls =
    typeof answer === "string"
      ? undefined
      : [answer].flat().map((call, index) => ({
          index,
          id: `call_${crypto.randomUUID()}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }));
  const delta = toolCalls ? { tool_calls: toolCalls } : { content: answer };
  const frame = completionFrame({ role: "assistant", ...delta }, null, { id, model });
  const end = completionFrame({}, toolCalls ? "tool_calls" : "stop", { id, model });
  return `data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`;
}

/** {@link completionStream} as the response of a `fetch` handler. */
export function completionResponse(answer: CompletionAnswer): Response {
  return new Response(completionStream("chatcmpl-1", "scripted", answer), {
    headers: { "content-type": "text/event-stream" },
  });
}
