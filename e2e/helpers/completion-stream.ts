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
  const frame = {
    id,
    model,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
  };
  const end = {
    ...frame,
    choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
  return `data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`;
}

/** {@link completionStream} as the response of a `fetch` handler. */
export function completionResponse(answer: CompletionAnswer): Response {
  return new Response(completionStream("chatcmpl-1", "scripted", answer), {
    headers: { "content-type": "text/event-stream" },
  });
}
