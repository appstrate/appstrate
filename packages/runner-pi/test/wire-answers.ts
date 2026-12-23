// SPDX-License-Identifier: Apache-2.0

/** What a scripted model answers, in each wire format a run may call its provider in. */

export type WireFormat =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "mistral-conversations"
  | "google-generative-ai";

export interface WireCall {
  id: string;
  name: string;
  /** As the model wrote them: an object is serialized, a string sent as it is. */
  arguments: unknown;
}

export interface WireAnswer {
  /** Signed where the format signs it: only the model that wrote it may be given it back. */
  reasoning?: string;
  text?: string;
  calls?: readonly WireCall[];
  /** What the usage says of the prompt. */
  promptTokens?: number;
  /** Stopped at the output limit. */
  cut?: boolean;
  /** Tells this answer's own items from another's. */
  id?: string;
}

const argumentsOf = (call: WireCall): string =>
  typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);

function anthropicEvents({ reasoning, text, calls = [], promptTokens = 100, cut, id }: WireAnswer) {
  const blocks = [
    ...(reasoning !== undefined
      ? [
          {
            block: { type: "thinking", thinking: "", signature: "" },
            deltas: [
              { type: "thinking_delta", thinking: reasoning },
              { type: "signature_delta", signature: `sig_${id}` },
            ],
          },
        ]
      : []),
    ...(text !== undefined
      ? [{ block: { type: "text", text: "" }, deltas: [{ type: "text_delta", text }] }]
      : []),
    ...calls.map((call) => ({
      block: { type: "tool_use", id: call.id, name: call.name, input: {} },
      deltas: [{ type: "input_json_delta", partial_json: argumentsOf(call) }],
    })),
  ];
  return [
    {
      type: "message_start",
      message: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        usage: { input_tokens: promptTokens, output_tokens: 0 },
      },
    },
    ...blocks.flatMap(({ block, deltas }, index) => [
      { type: "content_block_start", index, content_block: block },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: cut ? "max_tokens" : calls.length > 0 ? "tool_use" : "end_turn" },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ];
}

function responsesEvents({ reasoning, text, calls = [], promptTokens = 100, cut, id }: WireAnswer) {
  const items: Array<Record<string, unknown>> = [
    ...(reasoning !== undefined
      ? [
          {
            type: "reasoning",
            id: `rs_${id}`,
            summary: [{ type: "summary_text", text: reasoning }],
            encrypted_content: `enc_${id}`,
          },
        ]
      : []),
    ...(text !== undefined
      ? [
          {
            type: "message",
            id: `msg_${id}`,
            role: "assistant",
            status: "completed",
            phase: calls.length > 0 ? "commentary" : "final_answer",
            content: [{ type: "output_text", text, annotations: [] }],
          },
        ]
      : []),
    ...calls.map((call, at) => ({
      type: "function_call",
      id: `fc_${id}_${at}`,
      call_id: call.id,
      name: call.name,
      arguments: argumentsOf(call),
    })),
  ];
  return [
    ...items.flatMap((item, output_index) => [
      {
        type: "response.output_item.added",
        output_index,
        item:
          item.type === "function_call"
            ? { ...item, arguments: "" }
            : item.type === "message"
              ? { ...item, content: [] }
              : { ...item, summary: [] },
      },
      { type: "response.output_item.done", output_index, item },
    ]),
    {
      type: cut ? "response.incomplete" : "response.completed",
      response: {
        id: `resp_${id}`,
        status: cut ? "incomplete" : "completed",
        ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        output: items,
        usage: { input_tokens: promptTokens, output_tokens: 5, total_tokens: promptTokens + 5 },
      },
    },
  ];
}

function completionsChunks(
  { reasoning, text, calls = [], promptTokens = 100, cut, id }: WireAnswer,
  reasoningDelta: (reasoning: string) => Record<string, unknown>,
) {
  const chunk = (delta: unknown, finish: string | null, usage?: unknown) => ({
    id: `chatcmpl_${id}`,
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  });
  return [
    ...(reasoning !== undefined
      ? [chunk({ role: "assistant", ...reasoningDelta(reasoning) }, null)]
      : []),
    chunk(
      {
        role: "assistant",
        ...(text !== undefined ? { content: text } : {}),
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((call, index) => ({
                index,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: argumentsOf(call) },
              })),
            }
          : {}),
      },
      null,
    ),
    chunk({}, cut ? "length" : calls.length > 0 ? "tool_calls" : "stop", {
      prompt_tokens: promptTokens,
      completion_tokens: 5,
      total_tokens: promptTokens + 5,
    }),
  ];
}

/**
 * Gemini has no block events: every chunk is a partial response, its usage cumulative. Of calls
 * made together, it signs the first, and here the last part of an answer, which is empty.
 */
function googleChunks({ reasoning, text, calls = [], promptTokens = 100, cut, id }: WireAnswer) {
  const chunk = (parts: unknown[], candidatesTokenCount: number, finishReason?: string) => ({
    candidates: [
      { index: 0, content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) },
    ],
    usageMetadata: {
      promptTokenCount: promptTokens,
      candidatesTokenCount,
      totalTokenCount: promptTokens + candidatesTokenCount,
    },
    modelVersion: "m",
    responseId: `resp_${id}`,
  });
  return [
    ...(reasoning !== undefined
      ? [chunk([{ thought: true, text: reasoning, thoughtSignature: btoa(`sig_${id}`) }], 1)]
      : []),
    ...(text !== undefined ? [chunk([{ text }], 2)] : []),
    ...(calls.length > 0
      ? [
          chunk(
            calls.map((call, at) => ({
              functionCall: {
                id: call.id,
                name: call.name,
                args: JSON.parse(argumentsOf(call)) as unknown,
              },
              ...(at === 0 ? { thoughtSignature: btoa(`call_sig_${id}`) } : {}),
            })),
            4,
          ),
        ]
      : []),
    chunk([{ text: "", thoughtSignature: btoa(`end_sig_${id}`) }], 5, cut ? "MAX_TOKENS" : "STOP"),
  ];
}

/** `answer` as the event stream of `format`. */
export function wireResponse(format: WireFormat, answer: WireAnswer): Response {
  const own = { id: "1", ...answer };
  const events: Array<Record<string, unknown>> =
    format === "anthropic-messages"
      ? anthropicEvents(own)
      : format === "openai-responses"
        ? responsesEvents(own)
        : format === "google-generative-ai"
          ? googleChunks(own)
          : completionsChunks(own, (reasoning) =>
              format === "mistral-conversations"
                ? { content: [{ type: "thinking", thinking: [{ type: "text", text: reasoning }] }] }
                : { reasoning_content: reasoning },
            );
  const blank = format === "google-generative-ai" ? "\r\n\r\n" : "\n\n";
  const frames = events.map(
    (event) =>
      `${format === "anthropic-messages" ? `event: ${String(event.type)}\n` : ""}data: ${JSON.stringify(event)}${blank}`,
  );
  return new Response(frames.join("") + ("choices" in events[0]! ? "data: [DONE]\n\n" : ""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

type Wire = Record<string, unknown>;

/** The breakpoint moves to the newest message; it is no part of the cached text. */
const bytes = (value: unknown): string =>
  JSON.stringify(value, (key, inner: unknown) => (key === "cache_control" ? undefined : inner)) ??
  "";

const messagesOf = (body: string): Wire[] => {
  const { messages, input, contents } = JSON.parse(body) as Record<string, Wire[] | undefined>;
  return messages ?? input ?? contents ?? [];
};

/** The instructions open the conversation, or are beside it (Anthropic's and Gemini's formats). */
const opensWithInstructions = ([first]: Wire[]): boolean =>
  first?.role === "system" || first?.role === "developer";

/** A request's conversation, each message as the bytes sent, its instructions left out. */
export function sentMessages(body: string): string[] {
  const messages = messagesOf(body);
  return messages.slice(opensWithInstructions(messages) ? 1 : 0).map(bytes);
}

/** What a provider caches ahead of the conversation: the tools, then the instructions. */
export function sentOpening(body: string): { tools: string; instructions: string } {
  const { tools, system, instructions, systemInstruction } = JSON.parse(body) as Wire;
  const messages = messagesOf(body);
  return {
    tools: bytes(tools),
    instructions: bytes([
      system ?? instructions ?? systemInstruction,
      opensWithInstructions(messages) && messages[0],
    ]),
  };
}
