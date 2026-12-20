// SPDX-License-Identifier: Apache-2.0

/**
 * One streamed OpenAI Chat Completions answer, as the suite's local model servers send it: a
 * `chat.completion.chunk` carrying the reply (text or one tool call), a closing chunk with its
 * `finish_reason` and usage, then `[DONE]`.
 */

export type CompletionAnswer = string | { name: string; arguments: Record<string, unknown> };

/** The `text/event-stream` body answering `model` with `answer`. */
export function completionStream(id: string, model: string, answer: CompletionAnswer): string {
  const toolCall =
    typeof answer === "string"
      ? undefined
      : {
          index: 0,
          id: `call_${answer.name}`,
          type: "function",
          function: { name: answer.name, arguments: JSON.stringify(answer.arguments) },
        };
  const delta = toolCall ? { tool_calls: [toolCall] } : { content: answer };
  const frame = {
    id,
    model,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
  };
  const end = {
    ...frame,
    choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
  return `data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`;
}
